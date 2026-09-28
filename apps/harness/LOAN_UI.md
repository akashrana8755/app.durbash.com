# Durbash loan-agency interface

The React/Vite frontend now opens the India loan-agency workspace at `/`. The existing authenticated kernel developer harness remains available at `/developer`.

## Run locally

For the normal PostgreSQL-backed workspace, follow [the setup guide](../../docs/runbooks/loan-ui-postgres.md). After configuring `.env`, migrating, and seeding local access:

```sh
pnpm dev
```

Generate a local access token with `pnpm auth:token` in another terminal and paste it into **Connect workspace**. The normal UI needs the kernel API and PostgreSQL. Navigation uses URL hashes, such as `/#campaigns` and `/#daily-work`.

An explicitly separate preview remains available with `VITE_LOAN_DATA_MODE=demo pnpm dev:harness`. Its loan records use local demo storage. The Database page always requires an authorized server session and never substitutes sample knowledge. Production builds should use `VITE_LOAN_DEPLOYMENT=true`, which forces server mode and excludes the developer harness.

## Implemented UI

- Dashboard with metrics computed from the workspace records.
- Daily work with task filters, completion, and reopening.
- Shared WhatsApp-style inbox and customer conversation drawer, separate reply/note drafts, advisor handoff, reply-window checks, template selection, and opt-out blocking.
- CRM contacts, customer groups, and multiple loan applications per customer; Active/Closed/All application views, editable customer profiles, optional loan details, closure history, and document checklist verification.
- Campaign list, performance detail, lead filters, and a five-step creation flow with customer groups or CSV import, consent exclusions, deduplication, AI/human assignment, document selection, product-specific funnels, approved-template preview, and IST scheduling preference.
- Funnels, AI agent configuration, templates, and document library. Operational summaries live in Dashboard; actionable queues live in Daily work. The former AI Insights route falls back to Dashboard.
- Knowledge database with source uploads, generated Q&A review, evidence, publication, replacement versions, agent assignments, and retrieval testing.
- AI agent creation from JSON, import preview and validation, full configuration persistence, replacement, and JSON export; a copyable/downloadable ChatGPT prompt and valid loan enquiry example.
- Per-stage funnel follow-up sequences with independent delays, approved templates, IST sending hours, and an interactive timing/stopping-rule preview.
- Responsive layouts, keyboard navigation, and authenticated PostgreSQL persistence with save/error/conflict feedback; a separate opt-in offline demo.

The shared header contains a sidebar section → current page breadcrumb, compact save status, refresh control, and account avatar. Workspace and channel cards and the global timezone badge are omitted. Messaging configuration appears in owner-only **Settings → Connections**; the main workspace only shows a channel notice when configuration is missing or cannot be checked. A configured simulator is not proof of service health. Save failures and conflicts retain the existing retry, draft-download, and reload protections. Legacy browser import/cleanup actions appear below the header only in token-based workspaces with an existing browser copy.

In a hosted workspace with the simulator enabled, owners can open **Account menu → Test with Whap** at `/whap/`. The familiar Whap interface uses staff sessions, requires an explicit fictional-data declaration to register a campaign’s current leads, and shows only registered test leads. Messages and document attachments use the normal Durbash processing pipeline and database; no messages reach real WhatsApp. History is paginated, and browser drafts are kept only in memory and cleared when access expires.

In the local connected workspace, owners can open **Account menu → Test with Whap** to launch the simulator on port `3311` in a separate tab before configuring WhatsApp API credentials. The shortcut requires the configured Whap channel and an HTTP portal on `127.0.0.1` or `localhost`, preserving that hostname for simulator access; it also supports the local legacy operator connection. The local shortcut is omitted from offline demos, remote portals without hosted simulation, and non-owner staff menus because the simulator does not scope its conversations by advisor. Opening it does not send messages or change the configured channel.

The theme reuses Durbash's existing icon and brand colors: `#ff4b1f`, `#ec3508`, `#191918`, and neutral surfaces. Assets are included in `public/`; the frontend has no dependency on another checkout.

The sidebar uses the exact [full logo from durbash.com](https://durbash.com/durbash-logo-transparent.png), including its custom wordmark. Preview avatars and the favicon use the [live website icon](https://durbash.com/icon.png). Both assets are copied unchanged.

## Data boundary

The normal UI loads and saves through authenticated `GET`/`POST /api/v1/loan-workspace`. PostgreSQL is the source of truth. Migration 0037 adds tenant-scoped `loan` tables for contacts, applications, campaigns, agents, templates, library metadata, funnels, tasks, and messages, plus relationship tables. Each record has its own row; flexible details and agent configurations use JSONB. Migration 0038 lets the migration role inspect the new schema during the security audit. Workspace identity comes from the authenticated principal's active membership, with separate `loan:read` and `loan:write` permissions and forced row-level security.

A save is one transaction with an expected workspace revision. Concurrent stale saves return 409 instead of overwriting newer data. The UI serializes its writes, keeps newer pending edits, and shows **Saved to PostgreSQL** only after acknowledgment. Errors pause editing and offer retry where appropriate, download of an unsaved draft, or explicit reload. Pending data is held in memory, so download it before closing a failed save. Other sessions see changes after **Refresh latest** or reopening; this is not realtime collaborative editing.

A newly connected server workspace starts empty. **Import browser workspace** is offered only if the server is empty and an old browser copy exists. The user reviews counts and confirms the import; the browser copy is retained. Server mode never silently seeds demo customers, falls back to browser storage, or resets shared data from the demo reset control. Access tokens stay in tab session storage, not bundled frontend configuration. Customer records are not saved to local storage in server mode.

Metadata saves accept a bounded snapshot (4 MiB maximum HTTP body), validate references, and upsert stable record IDs atomically. Migration 0041 separates append-only messages: `POST /api/v1/loan-workspace/messages` saves one record with idempotent retries, and `GET` reads indexed contact-scoped pages (50 by default, maximum 100). Metadata snapshots contain `messages: []` plus small conversation summaries, so history size does not enlarge ordinary loads or saves. The Inbox and CRM history offer **Load older messages** and **Refresh messages**. Pending retries retain their ID across navigation, and refreshing the workspace is blocked until they resolve. Metadata writes do not execute agent JSON, schedule follow-ups, send WhatsApp messages, or activate kernel conversations. Loan UI records remain separate from the kernel's agent/conversation runtime records. Library and applicant-document records still retain metadata and receipt/verification status only; private applicant-file bytes need a separate storage integration. Knowledge source uploads use their own authenticated knowledge endpoints.

In explicit **demo** mode only, fictional fixtures and local changes use `durbash.loan-workspace.v1`, and the workspace information control can reset them. Template approvals and campaign delivery statistics in those fixtures are samples, not external service responses.

## Knowledge database

Open **Database** to create a knowledge collection, upload a text PDF/TXT/Markdown source (up to 512 KB), paste source text, or add a manual FAQ. Review the generated question/answer drafts against their source passages, edit or approve answers, and publish the reviewed version. Replacements retain the previous version history. **Test knowledge** retrieves published answers and their evidence; unsupported or conflicting results are shown explicitly. Scanned PDFs require text extraction before upload.

Database uses the same `durbash.loan-access-token` session as the loan workspace, with the server enforcing knowledge permissions. It has no separate login, developer token fallback, or local demo knowledge. Expired sessions should be reconnected through the workspace connection. **Assign agents** lists agents registered for live execution; uploading an agent JSON in the loan UI does not register that agent with the runtime.

The existing **Library** remains accessible for campaign handouts and document metadata, with links between Library and Database. Knowledge uploads and published answers are separate from Library metadata and the aggregate loan workspace save.

## CRM profiles and application outcomes

Open **CRM** and choose **Active applications**, **Closed applications**, or **All applications**. The same views are available under the **Applications** tab. Contacts remain shared identities; closing one loan application does not close the customer's other applications. Approved loans remain active until disbursement. Application filters include product, stage, customer group, advisor, campaign, and funnel. Closed/All views also offer outcome and closure-date filters (IST). Campaign/funnel filtering uses explicit application links.

Click a customer's name to open **Overview · Applications · Documents · WhatsApp history**. Name and Indian mobile number are enough to create a customer. Email, location, language, occupation, and employer/business details can be added later. Applications require a customer and loan product; an unknown requested amount is stored as `0` and displayed as **Not provided**. Optional loan purpose, tenure, income, existing EMI, employment duration, credit score, product-specific details, advisor notes, and next action belong to each application. Profile edits preserve other applications and can be cancelled before saving. Documents retain checklist receipt/verification status only; actual applicant-file uploads are not connected.

Use **Close application** to record Disbursed, Declined, Withdrawn, or Not interested with a reason. Closure records the timestamp and previous stage. Reopening requires a reason and an active stage, preserves the closure history, and starts a fresh stage-entry clock. Older Closed/Disbursed records still appear in the Closed view; absent closure dates/reasons are shown as not recorded and are excluded when a date filter is applied. Closing preserves conversation history and manual tasks. Closed applications and terminal stages always stop the follow-up simulation, including when a terminal funnel stage has messages configured. This does not introduce a live sending/scheduling service.

## Agent JSON upload

Open **AI Agents → Create agent**. Expand **Create your agent with ChatGPT** for a prompt containing the supported format and a complete example. Customize it in ChatGPT, download the returned `.json`, and upload it here. Files are limited to 256 KB. Review the instructions, language, steps, and connections, then save. New agents start disabled; enable them when ready to select them in demo campaigns.

Use **Configure → Upload JSON** to attach a file to a seeded agent. **Replace JSON** stages a new configuration; only saving replaces the current file. The internal agent ID and its campaign assignments remain intact. **Download JSON** exports the complete uploaded document, including additional metadata, with normalized JSON formatting. The local import revision increments independently of the file's own version. Profile fields label the agent in the workspace; the uploaded document defines its conversational behaviour.

Validation checks required fields, supported conversation/end nodes, unique IDs, one start, outcome-to-edge agreement, valid endpoints, reachable steps, and paths to an end. Loops with exits are supported. The reference `durbash-agent.json` format is accepted without changing its instructions; voice wording produces a WhatsApp review notice. Nonempty executable `flow.functions` and unsupported action node types are rejected. Uploaded instructions are displayed as text and never executed by this frontend.

The full configuration is retained in PostgreSQL in server mode, not just upload metadata. It remains in browser storage only in explicit demo mode. Server-side structure, size, graph-reference, and workspace validation run before persistence. Model requests, WhatsApp execution, and production agent publishing still require a runtime integration.

## Funnel follow-ups

Use **Funnels → Create funnel** to enter a unique name, choose a loan product, and select/reorder stages. New funnels are saved to the connected workspace and are immediately available in campaign setup for that product. Follow-ups begin unconfigured. Cancelling the form leaves existing data unchanged. Funnel card application totals are explicitly product-level; campaign totals are specific to the funnel. Conversation follow-up previews use the application's unambiguous campaign-linked funnel, or the sole funnel for its product; multiple possible funnels require reviewing campaign assignments.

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
pnpm --filter @durbash/harness test:e2e:server
```

If the machine has Chrome but lacks the Playwright Chromium download, run:

```sh
PLAYWRIGHT_CHANNEL=chrome pnpm --filter @durbash/harness test:e2e
```

Browser tests cover the original harness, campaign creation/import/filter retention, CRM/task persistence, correct application context, note/reply isolation, consent/reply windows, and mobile layout containment.

Agent import unit tests cover invalid structures and routing; browser tests cover upload/reload/export, replacement and cancellation, duplicate imports, invalid-file recovery, generation downloads, and narrow mobile layouts.

Follow-up tests cover independent and actual-send delays, IST windows/weekends, shared limits, stopping conditions, invalid templates/settings, persisted stage sequences, and responsive editing/preview.

CRM profile tests cover minimal intake, optional information and draft cancellation, shared contact versus separate application details, document verification, closed/active filtering, close/reopen history, and terminal-stage follow-up cancellation.

Persistence tests cover authenticated API admission, tenant isolation, real PostgreSQL record/JSON round trips, concurrency conflicts, transactional rollback, UI save serialization, connection failures, authentication expiry, explicit browser import, and fresh-session loads. The server-mode browser suite mocks HTTP responses for deterministic failure cases; database integration tests exercise real PostgreSQL.
