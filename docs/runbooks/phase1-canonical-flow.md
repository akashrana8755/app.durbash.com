# Phase 1 canonical-flow runbook

## Purpose and boundary

This runbook proves the internal Phase 1 path from an authenticated local
message to tenant-scoped CRM state, a completed AgentRun, an outbound local
message, normalized Phase 2 context records, and Phase 3 post-turn state
processing. It uses the scripted fake provider and seeded evidence. It does not
call a live model, deliver a customer message, or book a viewing.

## Preconditions

From the repository root:

```bash
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
pnpm dev
```

Keep these local settings enabled:

```text
KERNEL_PROCESS_MODE=all
INTERNAL_HARNESS_ENABLED=true
PHASE1_ENABLED=true
KERNEL_WORKER_ENABLED=true
OUTBOX_DISPATCHER_ENABLED=true
LLM_PROVIDER=fake
```

The seed's published configuration version 5 independently snapshots
`context_policy_version=2` and `state_policy_version=1`. There is no Phase 3
environment toggle; published version 4 is the local policy-0 rollback target.

Readiness must report compatible migrations and PostgreSQL availability:

```bash
curl --fail-with-body http://127.0.0.1:3000/health/live
curl --fail-with-body http://127.0.0.1:3000/health/ready
```

Generate the default workspace-A token:

```bash
pnpm auth:token
```

The default seed deliberately reuses contact, conversation, message, memory,
and knowledge UUIDs in workspace B. Seeing `Amit` in workspace A and `Neha` in
workspace B under the same contact UUID is a tenant-isolation canary, not a
globally unique-ID assumption.

## Recommended: exercise the workbench

1. Open `http://127.0.0.1:5173` and save the printed token as a custom token.
2. Confirm the Phase 1 workbench shows `Amit` and a seeded local conversation.
3. Select the conversation and submit exactly:

   ```text
   My budget can go up to ₹70 lakh if it is close to the metro. Can we view WT-102 this Sunday?
   ```

4. The harness generates one `clientMessageId` and one idempotency key, accepts
   the message, and polls the returned AgentRun every 800 ms for up to 60
   seconds.
5. Wait for `COMPLETED`. The local message stream should then contain one new
   inbound message and one outbound agent response. Refresh once if the
   separately queued post-turn state run has not appeared yet; response
   completion intentionally precedes state completion.

The expected canonical run uses three model invocations and two sequential
tool calls, for five total steps:

1. `crm.update_contact_fields@1` changes `budget_max` to
   `{ "amount": 7000000, "currency": "INR" }` using the admitted message as
   evidence and the current contact version as a precondition.
2. CRM context is selectively rebuilt.
3. `viewing.check_availability@1` checks `WT-102` for Sunday using the seeded
   active memory, assigned knowledge policy, and deterministic adapter.
4. The final response offers `10:00 AM` or `2:00 PM`, repeats the ₹70 lakh
   constraint, and says that nothing has been scheduled.

Every admitted Phase 1 run snapshots fixed ceilings of three model calls, four
tool calls, six total model/tool steps, 30 seconds, 4,000 context tokens, and
1,000 output tokens. Parallel tool calls are disabled; the canonical turn stays
inside those ceilings.

After the `post-turn` job, the trace should normally contain two context builds,
three model invocations, two tool executions, one CRM change, one retrieval
run, one accepted Memory candidate, and one completed state-processing run. The
canonical message does not create a CRM extraction candidate: its explicit
budget is already applied by the in-turn CRM tool, while the post-turn extractor
creates the distinct conditional metro/budget relationship Memory. Treat these
counts as canonical-fixture expectations, not general runtime contracts.

The state decision trace should show policy 1,
`deterministic-state-extractor-v1`, the exact admitted input/output sequence
window, one Memory candidate, and a `CREATED` outcome on a clean fixture. It also
records the deterministic summary outcome. Repeating independent matching
evidence can produce `REINFORCED`; repeating an already-linked evidence identity
produces `DUPLICATE`; exact completed state-run replay returns the stored result
without another write.

The current seed admits this fixture with context policy 2. Both the initial
build and the CRM refresh remain on the deterministic `DEEP` plan, use exact
CRM field routes, and persist planner, resolution, source-load/usage, ranking,
conflict, degradation, provenance, and token-usage decisions. The trace also
contains content-free `contextItems`; see the
[Phase 2 context-intelligence runbook](phase2-context-intelligence.md) for
interpretation and rollback.

See the [Phase 3 state-intelligence runbook](phase3-state-intelligence.md) for
the preferred-channel CRM extraction, vague-budget rejection, correction,
conflict, restricted-data, and rollback probes.

## Optional: use the HTTP API directly

Export the printed token without putting it in a URL:

```bash
export DURBASH_DEV_TOKEN='<development-token>'
export DURBASH_API='http://127.0.0.1:3000'
```

Create a new local conversation. Use a new stable idempotency key for a new
logical request; reuse the exact key and body only when intentionally testing a
replay.

```bash
curl --fail-with-body \
  -X POST "$DURBASH_API/internal/conversations" \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: manual-canonical-conversation-1' \
  --data '{
    "contactId":"10000000-0000-7000-8000-000000000001",
    "agentId":"00000000-0000-7000-8000-000000000201"
  }'
```

Copy `conversation.conversationId` from the `201` response:

```bash
export DURBASH_CONVERSATION_ID='<conversation-id>'
```

Admit the message. `clientMessageId` is the local-channel dedupe key and is
limited to 128 characters; message text is normalized and limited to 8192
UTF-8 bytes.

```bash
curl --fail-with-body \
  -X POST "$DURBASH_API/internal/conversations/$DURBASH_CONVERSATION_ID/messages" \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: manual-canonical-message-1' \
  --data '{
    "clientMessageId":"manual-channel-message-1",
    "text":"My budget can go up to ₹70 lakh if it is close to the metro. Can we view WT-102 this Sunday?"
  }'
```

Copy `agentRunId` from the `202` response, then poll status and inspect the
permission-projected trace:

```bash
export DURBASH_AGENT_RUN_ID='<agent-run-id>'
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/agent-runs/$DURBASH_AGENT_RUN_ID"
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/agent-runs/$DURBASH_AGENT_RUN_ID/trace"
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/conversations/$DURBASH_CONVERSATION_ID/messages"
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  "$DURBASH_API/internal/contacts/10000000-0000-7000-8000-000000000001"
```

## Replay and conflict checks

- Repeat the same conversation request with the same idempotency key and body:
  expect `201` with `replayed: true`.
- Repeat the same message request with the same idempotency key and body: expect
  `202` with the original IDs and `replayed: true`.
- Use a different idempotency key but the same `clientMessageId` and text:
  expect a channel replay of the original run.
- Reuse either key with changed request content: expect `409`; do not create a
  replacement key to mask an uncertain prior outcome.
- Read the run or trace with the other seeded workspace token: expect `404`
  without the foreign ID in the body.

## Troubleshooting

| Symptom                                 | Check                                                                                                                                                                      |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Phase 1 routes return `404`             | Both `PHASE1_ENABLED` and `INTERNAL_HARNESS_ENABLED` must be `true`; restart the API after changing flags.                                                                 |
| Request returns `401`                   | Regenerate the short-lived token and verify issuer, audience, and local secret.                                                                                            |
| Request returns `403`                   | Verify the seeded active membership and the endpoint permission; never add a workspace selector to the request.                                                            |
| Run remains `CREATED`                   | `KERNEL_PROCESS_MODE` must include a worker and `KERNEL_WORKER_ENABLED` must be `true`; inspect worker logs and the `agent-turns` queue.                                   |
| Run ends `FAILED`                       | Inspect `failureCode`, events, and redacted trace. An expired partial run intentionally becomes `AGENT_RUN_INTERRUPTED`; a newer admitted turn can supersede an older run. |
| Run completes but state trace is absent | The `post-turn` job is separate. Verify the worker is still running and refresh the trace after it executes. Inspect its retry/dead-letter state if it remains absent.     |
| Memory candidate created no new record  | Confirm policy 1 and closed-grammar eligibility, then inspect `REJECTED`, `CONFLICT`, `DUPLICATE`, or `REPLAYED`; none creates a new active record.                        |
| No viewing slots are offered            | The tool requires the supported property reference plus active memory and reliable assigned knowledge evidence. It never falls back to an invented answer.                 |
| Readiness reports a migration mismatch  | Apply all migrations, then seed and run the catalog audit again. Do not edit an applied migration.                                                                         |

For repeatable automated proof, run `pnpm test:integration`; the Phase 1
integration scenario also verifies idempotency, cross-tenant hiding, projected
traces, and conservative recovery of an expired partial AgentRun.
