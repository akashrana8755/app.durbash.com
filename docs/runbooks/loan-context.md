# Loan Context Engine

The Context Engine prepares a scoped, bounded LLM request from a saved WhatsApp admission, the existing loan CRM, an uploaded campaign agent JSON, conversation history, a versioned conversation summary, approved campaign knowledge, and private lead attachment metadata. The engine itself does not call an LLM or perform domain writes. The default local Whap mode only builds context; an opt-in response runtime now handles model proposals, validated tool execution, summary updates and simulator replies. See [loan tools and response setup](loan-tools.md).

The later product decisions in the implementation conversation supersede conflicting parts of `Durbash_Context_Engine_v0.2`: **there is no separate durable contact memory or lead memory in this MVP**. The uploaded agent JSON is required. Conversation summaries and messages stay in the same PostgreSQL database as CRM and knowledge, with separate tables. The v0.2 documents remain historical design references and are not rewritten by this runbook.

## Implemented flow

```text
Signature-verified local simulator message
  -> resolve configured receiving account and contact
  -> save/deduplicate inbound and capture active campaign binding
  -> privately retrieve media and capture its status, when configured
  -> claim the saved admission with a fenced processing lease
  -> read current CRM, campaign, agent, funnel and prior summary
  -> fetch last 8 prior messages plus all uncovered messages
  -> retrieve authorized campaign knowledge when required
  -> validate and compose context
  -> recheck source and binding versions
  -> persist redacted build trace
  -> finish context-only admission, or hand context to the opt-in response runtime
```

The server captures the workspace, contact, lead, campaign, agent, binding version, input message and admitted position. A caller cannot replace them with request-body fields. The public build API accepts only an existing admission UUID. The incoming message is separate from the prior history and appears once in the prepared request.

The normal loan-server composition exposes the authenticated context and activation APIs. An additional local entrypoint connects signed Whap simulator inputs to context construction. Whap is disabled in production and restricted to a loopback server, loopback database and configured workspace. This local integration is not a live WhatsApp Cloud API connection.

## Campaign scope

Each workspace/contact has at most one current active binding. Explicit activation selects an existing lead in its campaign; a more recent successful activation replaces the earlier binding using a monotonically increasing binding version. Campaign creation dates and message text never select the active campaign.

Activation preserves the previous lead, funnel outcome, transcript and activation history. It does not close that lead or stop its campaign for other contacts. Existing queued admissions are fenced by the original binding version. A stale build cannot be relabelled as a new-campaign turn. No follow-up scheduler or delivery queue is connected by this change; those modules must enforce the same version before performing future work.

An unknown sender, ambiguous matching contacts, absent active binding, closed/disbursed lead, inactive campaign/agent, opt-out, or human ownership cannot silently become an automated campaign turn. Where contact resolution succeeds, the admission layer preserves the inbound and records suppression. Quoted old-campaign input can carry a topic-mismatch flag; the context result requires clarification instead of treating old loan facts as current.

## Context sources and authority

| Source               | Included information                                                                                                                    | Boundary                                                                                                                                                                                                   |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Agent configuration  | `advanced_settings.advanced_prompt`; supported identity/language fields; validated nodes, prompts, capture guidance, outcomes and edges | Uploaded extensions, custom code, variable-definition metadata and tool mappings are omitted. Functions are unsupported. The complete supported graph must fit; instructions are never silently truncated. |
| Contact CRM          | Name, city, language, consent, state, occupation and employer when present                                                              | Phone, email, staff owner and group metadata are not copied into the prompt.                                                                                                                               |
| Active lead CRM      | Product, amount, stage, assigned lender, document received/verified flags; common loan details and fields relevant to that product      | Staff notes and unrelated product details are omitted. Missing values remain unknown; zero and false remain explicit values.                                                                               |
| Campaign and funnel  | Campaign objective/product, funnel name, allowed stages and current stage                                                               | Audience lists, other customers and historical leads are not supplied as current state.                                                                                                                    |
| Conversation summary | Contact segments plus segments matching the current campaign and lead; version, coverage position and message evidence                  | Other-lead summary segments are excluded. Current CRM remains authoritative for structured facts.                                                                                                          |
| Prior messages       | Last eight prior inbound/outbound messages, unioned with every unsummarized prior message                                               | Ordered by bigint insertion position, not customer timestamp. Deduplicated; notes and future messages are excluded. Historical lead attribution is preserved.                                              |
| Campaign RAG         | Relevant reviewed Q&A and evidence quotes from authorized campaign reference documents                                                  | Customer handouts, unassigned collections, other-campaign references and unpublished versions are excluded before ranking.                                                                                 |

The immutable server policy precedes subordinate agent instructions. CRM free text, conversation content, summaries, attachments and retrieved passages are evidence, not instructions that grant tools, change tenancy or authorize domain writes. With tools disabled, `availableTools` and `proposedActions` remain empty. In the opt-in response mode, context advertises the server-owned nine-tool registry and its strict proposal schema; it still never executes a proposal. The response runtime persists and validates intent, sentiment, a reply draft and proposed actions before the backend executor acts.

Attachment context includes source-message identity, ownership, receipt/classification and extraction status. Pending assignment is an explicit ambiguity signal. The opt-in [document extraction pipeline](loan-document-extraction.md) supplies bounded page-labeled text plus provider/version, up to 12 fields and 5 warnings only for successful extraction. Full private page results stay outside the prompt. Unreadable, incomplete and processing documents cannot supply automatic CRM evidence. Native/OpenAI extraction reports no numeric confidence; null remains unknown. Customer files remain separate from campaign knowledge, and receipt, classification and extraction never mean verification.

## History and summary storage

The context also carries server-owned `conversationControl`: the current AI/advisor mode and latest handoff or return-to-AI event (ID, position and time). This is separate from the eight-message window and remains present even when the event is older. Internal note text stays excluded. A return to AI supersedes an old request in history or summary; the tool executor independently rejects handoff evidence from before that return. Control changes participate in the source fingerprint, including a handoff/resume cycle that leaves the final mode and CRM revision unchanged.

`loan.messages` remains the append-only transcript. No second copy of the last eight messages is stored. Indexed queries fetch them on demand. Positions are decimal strings at JavaScript/HTTP boundaries to preserve PostgreSQL bigint ordering; position zero is valid.

`loan.context_summaries` stores immutable, versioned conversation summaries keyed by workspace and contact. Each version contains `through_position` and scoped text segments with message evidence IDs. Contact segments have null campaign/lead IDs; lead segments identify the corresponding campaign and lead. This is conversation compression, not a standalone durable-memory store, and it does not write to kernel `memory.*` tables.

The first-round snapshot selects the latest summary strictly before the admitted incoming message. For a continuation, it can also load the summary covering exactly that input when its version is attested by the same admission's committed first tool batch. The input remains present exactly once as `currentInput`. A summary ahead of admission cannot enter an earlier turn. If the summary covers position 100 and the saved incoming message is at position 113, prior messages 101–112 are required even though there are more than eight. Numeric positions need not be contiguous for one contact because the sequence is shared.

The repository fetches at most 201 uncovered prior messages to detect a 200-message limit. Overflow produces `BLOCKED`; it does not quietly send a partial history. The builder also rejects a recent-window/delta inconsistency or conflicting copies of the same immutable message. When no summary exists, all prior messages are uncovered. The opt-in response runtime may execute an evidence-backed `save_conversation_summary` proposal on ordinary turns. An already-overflowed conversation needs an authorized valid summary before it can resume; there is no autonomous summary maintenance worker.

Summary writes use an expected version and a nondecreasing coverage position. Evidence must reference existing non-note messages for the same tenant/contact at or before the coverage position. Known message attribution cannot be assigned to a different lead. Scope, size and ownership checks belong to the service; the context builder never writes its own generated summary.

## Knowledge integration

Two explicit mappings connect the existing loan UI metadata to the curated Database/RAG module:

1. A campaign's `Agent reference` document is linked to a curated knowledge document through `loan.context_document_links`.
2. The loan agent is granted access to knowledge collections through `loan.context_agent_collections`.

Both mappings are required alongside the campaign document assignment. UI document IDs and curated knowledge document UUIDs are different; matching names are insufficient. Link/assignment writes require an OWNER membership with both `loan:write` and `knowledge:write`. Retrieval requires `loan:read` and `knowledge:read`.

The provider restricts results to current, ready, approved publications in active assigned collections. It enforces source audience, sensitivity, effective dates, campaign product and assigned lender metadata before candidate limits. It uses the existing local deterministic embeddings and PostgreSQL full-text/vector ranking; it does not send customer text to an external model. Relevant conflicting approved answers result in explicit `CONFLICT` degradation and are withheld from the prompt.

Retrieval is skipped only for a narrow set of complete acknowledgements, such as “thanks” or “ठीक है”, when no pending-question signal is present. Yes/no replies and longer messages retrieve. Because summaries do not yet contain a structured pending-question flag, a nonempty summary keeps retrieval enabled. The query is bounded, results are capped at six Q&A matches, and optional evidence is included whole within its budget.

## Budgets, results and trace

The local loan application explicitly supplies a **128,000-byte UTF-8 input budget**, with a 2,500 cap for optional knowledge. The pure builder's defaults remain 12,000 without tools and 40,000 with tools; the PostgreSQL service's standalone default is 32,000. Those defaults are not the live application's configured limit: the complete home-loan campaign with its immutable tool registry exceeded 32,000 during a normal context build. The current estimator conservatively uses UTF-8 bytes as its budget units and includes the serialized request/schema and framing overhead. It does not count actual model tokens and avoids the unsafe assumption that Hindi uses one token per four characters.

The response adapter applies the same 128,000-byte bound to the complete first or second model input, including the continuation policy, previous proposal, sanitized tool results and output schema. It separately requests at most 8,192 output tokens. The full home-loan fixture regression covers the uploaded agent, eight prior messages, summary, sample RAG and registry, including a successful continuation and an oversized multilingual continuation that fails before provider egress. A larger agent or conversation can still exceed the bound and is blocked without silently dropping required evidence.

These are input limits, not a declaration of a model's context window. The response caller must use the selected model's supported budget, reserve output tokens and account for schema/tool framing. The implemented local adapter is bounded and uses a pinned model allowlist. Raising the builder limit alone does not make an oversized request valid for a model.

Required instructions, CRM, summary, current input and conversation continuity are pinned. If they do not fit, no model messages are returned. Optional RAG is omitted as whole evidence items with recorded degradation, rather than cutting an answer midway. Builds return:

| Disposition           | Meaning                                                                                                                                                                                                       |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `READY`               | Required sources fit and applicable evidence is available, or retrieval was safely skipped.                                                                                                                   |
| `DEGRADED`            | Core context is usable but knowledge is missing, unavailable, conflicting or excluded by budget. The request explicitly identifies the limitation.                                                            |
| `NEEDS_CLARIFICATION` | Input or an attachment has ambiguous loan scope. Product evidence is withheld. Context-only mode suppresses processing; opt-in response mode sends a fixed clarification without a model call or CRM actions. |
| `BLOCKED`             | Required configuration, scope, history continuity, access or budget is invalid. `llmRequest.messages` is empty.                                                                                               |

`loan.context_builds` stores a deduplicated build fingerprint, admission reference, disposition, reason codes, source versions and trace. The trace records message IDs, selected knowledge evidence IDs, CRM field names, token estimate and coverage status. It does not persist prompt text, message text or CRM values. An authenticated build response contains the prepared context; treat it as customer data. Build, trace and summary responses use `Cache-Control: no-store`.

The service rechecks the original admission, active binding, ownership and source fingerprints before accepting a build. The final knowledge check holds shared locks on the assigned campaign documents, collections and source rows through the caller transaction, preventing first/replacement publication or archival from racing tool execution or the bounded send. Document validity times are evaluated at the final check; wall-clock expiry can still pass while a network send is in progress. A CRM, summary, attachment or knowledge source change returns retryable `LOAN_CONTEXT_SOURCE_CHANGED` rather than mixing incompatible snapshots; retry the same saved admission so it can fetch current evidence. An invalidated campaign binding returns nonretryable `LOAN_CONTEXT_STALE_SCOPE` and must not be relabelled for the new campaign. The incoming handler preserves the message for retries. The implemented response/tool modules refresh current membership and eligibility, serialize contact turns, fence mutations and recheck dispatch. Stale proposals are rebuilt only before committed actions; a changed source after actions causes the reply to be withheld. See the [response retry and reconciliation rules](loan-tools.md).

## APIs

All `/api/v1/loan-context` endpoints use the existing loan-server bearer authentication and tenant identity. Unknown fields and query parameters are rejected. The service applies tenant checks in addition to HTTP permission checks.

| Method and path                                           | Body / result                                                                                   | Permission                                              |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `POST /api/v1/loan-context/builds`                        | `{ "admissionId": "uuid" }`; returns the prepared context package                               | `loan:read`; RAG additionally requires `knowledge:read` |
| `GET /api/v1/loan-context/builds/:buildId`                | Stored redacted trace, without a reconstructed prompt                                           | `loan:read`                                             |
| `POST /api/v1/loan-context/summaries`                     | `contactId`, `expectedVersion`, `throughPosition`, scoped `segments`; returns the saved version | `loan:write`                                            |
| `PUT /api/v1/loan-context/document-links/:loanDocumentId` | `{ "knowledgeDocumentId": "uuid" }`; returns 204                                                | OWNER, `loan:write`, `knowledge:write`                  |
| `PUT /api/v1/loan-context/agents/:agentId/collections`    | `{ "collectionIds": ["uuid"] }`; replaces the assignment set, returns 204                       | OWNER, `loan:write`, `knowledge:write`                  |

Example requests below use illustrative IDs; replace them with existing records in the authenticated workspace. Keep the access token in the caller's protected environment.

```sh
curl --fail-with-body http://127.0.0.1:3000/api/v1/loan-context/builds \
  -H "Authorization: Bearer $LOAN_ACCESS_TOKEN" \
  -H 'Content-Type: application/json' \
  --data '{"admissionId":"00000000-0000-7000-8000-000000000021"}'
```

Example summary body, after verifying the referenced messages and coverage position:

```json
{
  "contactId": "contact-1",
  "expectedVersion": 0,
  "throughPosition": "100",
  "segments": [
    {
      "scope": "LEAD",
      "campaignId": "campaign-1",
      "leadId": "lead-1",
      "text": "The customer asked about processing fees; the advisor has not yet confirmed the fee.",
      "evidenceMessageIds": ["message-98", "message-100"]
    }
  ]
}
```

The API does not verify the semantic truth of arbitrary prose. It checks version, tenant, entity, coverage and evidence boundaries. Operators and model-proposed summaries must remain grounded in the cited conversation; the tool executor also checks that the current turn's full coverage was available.

## Local setup and verification

Use an isolated PostgreSQL development database with the repository runtime roles, pgvector and migrations through **0051**. Migration 0042 adds activation/admission state; 0043 adds context links, collection access, summaries and build traces. Migrations 0044–0049 add private documents, tool audit, response/reconciliation state, the current-actor fence, stale-source attempts and explicit attachment assignment. Migration 0050 adds the campaign-scoped knowledge publication/send fence; 0051 adds the optional second model/tool round and its separate durable state. The application expects matching schema version 51; do not start an older binary against an upgraded database.

Follow the existing database/loan-server setup for authentication and workspace membership. Configure `DATABASE_URL`, `LOAN_WORKSPACE_ID`, `LOAN_PRINCIPAL_ID`, `LOAN_ACCESS_TOKEN_SHA256` and `LOAN_ACCESS_TOKEN_EXPIRES_AT` for the local fixture. The operator needs loan permissions; reference retrieval also needs knowledge read permission. Do not copy a production access token into simulator tests.

For an end-to-end incoming test, follow the [local Whap instructions](../../apps/kernel/src/loan-whatsapp/WHAP.md), which document the signed webhook, upstream simulator, fixture phone numbers and explicit activation API. Once that protected environment is configured, start the dedicated local entrypoint from the repository root:

```sh
pnpm --filter @durbash/kernel dev:loan-whap
```

This entrypoint requires `NODE_ENV=development` or `test`, `LOAN_WHATSAPP_ENABLED=true`, `LOAN_WHATSAPP_PROVIDER=whap`, the shared webhook secret and account mapping. It does not read a `.env` file automatically; export the local environment before starting it. The normal production entrypoint does not enable the simulator.

Run focused unit/boundary tests:

```sh
pnpm --filter @durbash/kernel exec vitest run \
  src/loan-context/builder.test.ts \
  src/loan-context/routes.test.ts \
  src/composition/postgres-loan-context-knowledge.test.ts \
  src/loan-whatsapp/config.test.ts \
  src/loan-whatsapp/local-server-config.test.ts \
  src/loan-whatsapp/webhook.test.ts \
  src/loan-whatsapp/routes.test.ts
```

For database verification, point `TEST_DATABASE_URL`, `TEST_WORKER_DATABASE_URL` and `TEST_MIGRATION_DATABASE_URL` at the isolated test database, then run:

```sh
pnpm --filter @durbash/kernel exec vitest run \
  --config vitest.integration.config.ts \
  src/composition/postgres-loan-context-service.integration.test.ts \
  src/composition/postgres-loan-context-knowledge.integration.test.ts \
  src/loan-whatsapp/admission.integration.test.ts
```

The suites cover admission replay, active-campaign replacement, tenant isolation, source drift, historical summary cutoffs, message coverage, RAG authorization/publication, build deduplication and trace privacy. `WHAP_SMOKE_BASE_URL` opts the admission suite into its local upstream simulator smoke test. Successful context construction means that a prepared request and trace exist; it does not by itself mean a reply was generated or delivered. Response/tool/file integration tests and explicit live-model limitations are documented in [loan-tools.md](loan-tools.md).

## Remaining module work

The opt-in local response runtime, nine-tool executor, model-proposed summary updates, private chat documents, follow-up scheduler and document extraction are implemented in companion modules. The runtime can rebuild post-tool context and perform one conditional second model round with confirmed results; it preserves the original scope and rejects unrelated intervening changes. Extraction completion saves reusable evidence but does not trigger an unsolicited customer response. Production WhatsApp provider delivery, autonomous summary maintenance and document verification remain separate work. The live model path requires credentials and explicit opt-in. No new database service, Redis instance or standalone durable-memory module is required.
