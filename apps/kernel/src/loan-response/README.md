# Loan response runtime

This local Whap runtime consumes the same verified admission as the Context Engine. It persists the model proposal before tools run, executes an atomic tool batch, optionally calls the model again with confirmed results and executes a final batch, then records a send intent before sending. It does not add separate contact/lead memory. Intent and sentiment live in the private response turn record; conversation summaries remain in `loan.context_summaries`.

## Enable locally

Use the existing `dev:loan-whap` entrypoint and Whap configuration documented in `../loan-whatsapp/WHAP.md`. Response generation is disabled unless explicitly enabled:

```sh
export LOAN_RESPONSE_ENABLED=true
export LOAN_RESPONSE_PROVIDER=local
pnpm --filter @durbash/kernel dev:loan-whap
```

`local` is an honest wiring check: it sends a clearly labeled local test acknowledgement and proposes no business changes. The integration test injects scripted business proposals through the same validation, authorization, persistence, tool execution and sender used by a live model.

For explicitly authorized live model processing, configure `LOAN_RESPONSE_PROVIDER=openai`, `ALLOW_LIVE_LLM=true`, `OPENAI_API_KEY` and an approved pinned `LOAN_RESPONSE_MODEL`. The model allowlist is the existing `OPENAI_STATELESS_RESPONSES_MODELS` in `@durbash/llm`. `LOAN_RESPONSE_TIMEOUT_MS` defaults to 45000 and is bounded to 100–60000. Keep credentials in private environment configuration. Enabling this provider transmits the prepared CRM/conversation/document context to OpenAI; implementation tests do not make those calls.

The OpenAI adapter uses the fixed stateless Responses endpoint with `store:false`, no automatic API retries and a bounded response size. It returns a structured proposed-action batch using a strict provider wire schema. Every action must include both evidence arrays, even when one is empty. CRM patch fields are required and nullable on the wire; only those patch-field nulls become omitted fields before backend validation, meaning unchanged rather than cleared. Other nullable arguments retain their tool-specific meaning. The server validates the complete output against the immutable tool registry; uploaded agent JSON never supplies executable functions.

The local application supplies a 128,000 conservative UTF-8-byte input bound and a 2,500 knowledge-evidence cap. This is a local byte budget, not a count of actual model tokens. Both model rounds enforce that bound after including the output schema and, when present, the continuation envelope. The adapter separately requests at most 8,192 output tokens. `home-loan-budget.test.ts` uses the complete uploadable home-loan agent and campaign fixture to guard against rejecting an ordinary operational campaign at the smaller standalone builder default; oversized continuation inputs still fail before provider egress.

## Processing and recovery

- A four-minute lease serializes turns for one contact. Earlier unfinished admissions must finish before a later reply can begin; expired workers cannot execute tools or save a newer proposal.
- Model output and original context are durable before execution. Retries reuse that proposal. The first execution ID is the stable response turn ID; the second uses its own durably saved UUID, so a crash after a tool commit cannot duplicate CRM, task or summary updates.
- A context source conflict before any committed tools archives the old context/proposal in `loan.response_attempts` and permits a fresh build on the next retry. Three conflicting attempts suppress the reply and require review. A source conflict after tools committed preserves their outcome and withholds the reply.
- No-action replies and successful summary-only updates use one model call. Other successful actions and rejected batches trigger a second call with refreshed CRM/summary/document context, the previous proposal and correlated tool results. Successful handoff sends one fixed receipt, then pauses automation without a second call. Opt-out and lead closure suppress all replies, including a handoff receipt in the same batch.
- The second call may revise the reply or propose corrected/new actions. It cannot repeat a tool already applied in round one. Each batch remains atomic; successful first-round changes are retained. Rejection in round two withholds the reply, with no third round.
- Original and continuation context, model output and execution result are stored separately. A crash after either batch commits replays its recorded result. A failed model request may retry the same logical round, so the two-round bound does not promise at most two physical API attempts after failures or pre-action source rebuilds.
- The second model input treats prior arguments, text and tool strings as untrusted data. Only fixed result codes and bounded changed-field names are forwarded; raw database errors and before/after audit values are excluded. The complete request must fit the context input budget; oversized requests fail without sending a stale draft.
- Ambiguous campaign/document scope sends a fixed clarification question with no tools. Blocked context sends nothing.
- Before sending, the runtime rechecks current permissions, campaign binding, consent, takeover, lead eligibility, CRM revision, summary version and authorized knowledge. The normalized CRM phone must match the original persisted inbound sender.
- The final bounded simulator request runs while identity and workspace mutation locks are held. The sender uses only the configured local Whap endpoint.
- A durable `SENDING` record survives a crash. Any failure after the send is attempted is conservatively `UNKNOWN`; there is no blind resend, including after process restart. The original reply stays in the private outbox for owner review. Newer replies for that contact wait for reconciliation.
- A confirmed send appends exactly one outbound transcript message using its preallocated stable ID. The outbox links it to the turn and original admission/campaign.

### Handoff and return to AI

Context includes server-owned `conversationControl` (AI/advisor mode and the latest control event). Returning to AI supersedes earlier handoff requests without deleting history or rewriting the summary. The handoff tool rejects any cited customer message at or before the latest return-to-AI position (`HANDOFF_EVIDENCE_BEFORE_AI_RESUME`); a new request remains allowed. A rejected stale request can use the normal second round to answer the current message.

A committed handoff returns its internal `handoffMessageId`. Only that turn may send a fixed English/Hindi receipt through the existing outbox. It never sends the model's draft or resumes ordinary automation. Both send checks require that exact note to remain the latest handoff, human ownership to remain active, and the normal permission, consent, binding, revision and eligibility checks to pass. A contact lock serializes control changes through the bounded send. The receipt contains no RAG claims, so it does not rebuild knowledge after human takeover. A newer control event cancels it; ambiguous delivery still requires reconciliation and never causes automatic resend. Existing legacy handoffs without the receipt marker remain suppressed.

There is no autonomous recovery worker in this local version. Provider webhook retries reclaim transient failures and expired leases. Review unresolved `UNKNOWN`, suppressed and repeatedly failing turns through the authenticated status endpoint.

## Status and reconciliation

`GET /api/v1/loan-responses/:turnId` returns state, final intent/sentiment, final tool results, initial/continuation results, continuation reason, validated `modelRounds`, and provider ID. It excludes raw model prompts, reply text and source CRM data; all responses use `Cache-Control: no-store`.

An owner can call `POST /api/v1/loan-responses/:turnId/reconcile` after inspecting the local provider store:

```json
{
  "reconciliationId": "<new UUID, reused for retries of this same decision>",
  "outcome": "CONFIRMED_SENT",
  "providerMessageId": "<observed provider message ID>",
  "reason": "Observed the matching reply in the Whap conversation"
}
```

Confirmation appends the existing reply once and records an immutable review. `CANCELLED` with an explanatory reason resolves an uncertain turn without sending anything. This endpoint never accepts replacement reply text, lead selectors or resend instructions. Active send attempts cannot be reconciled until their lease expires.

## Tests

Run model/configuration and HTTP boundary tests:

```sh
pnpm --filter @durbash/kernel exec vitest run src/loan-response/model.test.ts src/loan-response/routes.test.ts
```

Apply migrations through **0051** (schema 51). Run `continuation.integration.test.ts` for conditional calls, correction, refreshed summaries, crash replay and the two-round limit.

Use the repository's isolated test database and the standard `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL`, `TEST_MIGRATION_DATABASE_URL` environment variables for `runtime.integration.test.ts`. Start a separate temporary pinned Whap instance on 4510 forwarding to `http://127.0.0.1:4519/webhooks/loan-whatsapp/whap`, with the test-only secret `local-whap-test-secret-at-least-32-bytes`:

```sh
WHAP_SMOKE_BASE_URL=http://127.0.0.1:4510 WHAP_SMOKE_WEBHOOK_PORT=4519 \
  pnpm --filter @durbash/kernel exec vitest run --config vitest.integration.config.ts src/loan-response/runtime.integration.test.ts
```

The full smoke boots the real application, receives a signed Whap event, runs actual CRM and summary tools, observes its outbound reply in Whap, verifies the authenticated status endpoint and checks duplicate replay. Other cases cover stale context rebuilds, expired worker fencing, failure after committed tools, uncertain sends/reconciliation, ordering, tenant isolation, revocation and clarification. No real customer messages or live model calls are needed.
