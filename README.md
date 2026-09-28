# Durbash kernel — Phase 0 foundation through Phase 12 guarded SMS delivery

Durbash is an executable multi-tenant SaaS kernel. Phase 0 establishes the
security, transaction, reliability, testing, and evaluation boundaries. Phase
1 adds one end-to-end, deterministic CRM conversation slice on top of those
boundaries. Phase 2 adds deterministic context planning, selective retrieval,
conflict handling, and durable decision traces. Phase 3 adds deterministic,
evidence-gated post-turn CRM and Memory state processing. Phase 4 adds one
replay-safe internal CRM task action through the canonical Tool Runtime. Phase
5 adds a versioned cross-subsystem scenario suite, deterministic semantic
judging, metrics and failure attribution, repeated-run evidence, and a
baseline-backed release gate. Phase 6 adds a versioned product-dependency API,
HTTP and runtime lifecycle hardening, bounded operational telemetry, safer
worker claim discipline, and database-enforced payload/performance bounds.
Phase 7 adds provider-neutral OIDC/JWKS access-token verification and signed,
tenant-bound keyset pagination for complete product-list traversal. Phase 8
adds a provider-neutral model validation/deadline boundary, bounded durable
retry and invalid-output-repair policy, physical-attempt evidence, and semantic
tool-call identity. Phase 9 adds deterministic local embeddings, tenant-safe
pgvector retrieval, lexical/semantic fusion, and versioned retrieval evidence;
Phase 10 adds governed, asynchronous ingestion for four local source types,
immutable artifacts and versions, lease-fenced atomic publication, explicit
current-version pointers, and content-safe lifecycle diagnostics. Phase 11
adds an explicitly authorized, worker-only OpenAI Responses API path with
pinned models, controlled egress, bounded process-local quotas, content-safe
telemetry, and separate live evaluation. Phase 12 adds one guarded text-only
Twilio SMS adapter with signed inbound forms, server-owned tenant routing,
durable delivery attempts, consent/ownership fences, and monotonic delivery
receipts. The repository is an internal MVP that deliberately refuses
production boot, not a production release.

## What is implemented

### Loan-agency UI persistence

The loan workspace at `/` now defaults to authenticated PostgreSQL storage through
`GET`/`POST /api/v1/loan-workspace`. Customer/application records, campaigns, agent
JSON, templates, funnels, tasks, messages, and document metadata are stored in
tenant-scoped `loan` tables. Saves are transactional and reject stale revisions.
The interface supports explicit import of an old browser workspace into an empty
server workspace, save/error feedback, and recovery downloads. Offline local
fixtures remain available only with `VITE_LOAN_DATA_MODE=demo`.

The loan UI is deployed at `https://app.durbash.com` using a dedicated production
persistence API. See the [Contabo operations guide](deploy/contabo/README.md),
[local storage setup](docs/runbooks/loan-ui-postgres.md), and
[UI feature guide](apps/harness/LOAN_UI.md). This adds storage only; it does not
connect WhatsApp delivery, live follow-up scheduling, applicant file storage, or
the UI's agent configuration to the kernel runtime. The existing production boot
restrictions remain in place.

The separate local Whap test runtime connects campaign agents, the context engine,
guarded CRM/funnel tools, response delivery, and staged follow-ups. Private lead
documents support opt-in background extraction: readable PDFs are parsed locally;
scans and photos use OpenAI when explicitly configured. Results stay with their
original lead and remain unverified. See the
[document extraction runbook](docs/runbooks/loan-document-extraction.md). This does
not add OCR to the shared campaign knowledge ingestion pipeline or enable it in
the production persistence deployment.

### Phase 0 foundation

- A TypeScript/pnpm modular monolith with enforced package boundaries.
- PostgreSQL 18 plus pgvector, separate owner/migrator/app/worker roles, forced
  row-level security, composite tenant keys, immutable migrations, and a
  catalog security audit.
- Verified development JWT identity, active workspace-membership resolution,
  immutable `ActorContext`, and transaction-local tenant context.
- Durable idempotency, append-only audit, inbox/outbox records, jobs,
  lease-version fencing, retries, and dead-letter transitions.
- A Fastify kernel API, background worker, deterministic two-tenant seed,
  internal React harness, and layered CI/evaluation gates.

### Phase 1 vertical slice

- Tenant-scoped CRM contacts and fields, local conversations and append-only
  messages, AgentRuns, tool executions, context builds, knowledge retrieval
  traces, conversation summaries, and memory candidates.
- Idempotent conversation creation and message admission. A repeated matching
  key replays the stored result; a key or channel-message ID reused with
  different content is rejected.
- A durable, partition-serialized `agent-turns` job and bounded sequential
  AgentRun lifecycle. Admission snapshots the input sequence, conversation
  version, published agent configuration, provider/model, tool-registry
  version, context-policy version, and execution limits.
- Deterministic context assembly with source budgets, provenance, trust labels,
  permission filtering, trace records, and selective refresh after a CRM write.
- A closed Phase 1 tool surface for an evidence-backed `budget_max` CRM update
  and a read-only Sunday viewing-availability check. Tool schemas never expose
  tenant or actor identity to the model.
- A deterministic scripted fake provider that exercises model/tool/model
  sequencing, records normalized trace metadata, and never stores hidden
  reasoning.
- A fenced `post-turn` job whose legacy policy-0 branch updates the conversation
  summary and proposes a deduplicated Memory candidate only when persisted
  evidence supports it; Phase 3 supplies the separately gated policy-1 branch.
- An internal workbench for contacts, conversations, message admission,
  AgentRun polling, metrics, and projected trace inspection.

### Phase 2 context intelligence

- A versioned deterministic planner that classifies each policy-2 run as
  `FAST` or `DEEP` before optional data is loaded. Strict acknowledgements and
  continuations take the fast path; business facts, questions, actions,
  history, and ambiguous references default to deep planning.
- Exact source routes and CRM field allowlists, plus bounded Memory and
  Knowledge queries. Permission-denied and planner-omitted sources are not read.
- Workspace-scoped query rewriting that resolves only explicit or unique
  references and preserves ambiguous or missing references as degradations.
- Deterministic authority/freshness/confidence/relevance ranking, semantic
  deduplication with supporting provenance, and explicit fact-conflict
  resolution. Raw fact values are hashed before entering the decision trace.
- Fixed FAST/DEEP budget profiles bounded by the admitted run maximum, stable
  exclusion reasons, and explicit unavailable/partial-source degradations.
- Durable plan, resolution, source-load/usage, ranking, conflict, provenance,
  and token-usage records. The trace API omits context content and
  permission-redacts CRM, Memory, and Knowledge metadata.
- Backward-compatible execution of immutable policy-1 AgentRun snapshots.
  Seeded configuration versions 4 and 5 both use context policy 2.

### Phase 3 state intelligence

- Migration `0030_state_intelligence.sql` adds immutable AgentRun state-policy
  snapshots, state-processing lifecycle/trace records, typed CRM field
  candidates, and semantic Memory identity, reinforcement, and supersession
  metadata under forced RLS and least-privilege grants.
- Published seed configuration version 5 activates
  `state_policy_version=1`; version 4 remains the candidate-only rollback
  snapshot. Missing policy is stored as version 0, and unsupported versions
  fail closed during worker re-attestation.
- The closed `deterministic-state-extractor-v1` recognizes only supported
  first-party channel preferences, metro/conditional-budget relationship
  preferences and corrections, property-interest episodes, vague-budget
  rejection, ambiguous metro signals, and restricted personal-identifier
  rejection.
- CRM proposals are persisted and decided through the CRM application command
  boundary with live field-policy validation, evidence-lineage checks,
  optimistic concurrency, stale-evidence ordering, and idempotent replay.
- Memory proposals are persisted and deterministically created, deduplicated,
  reinforced, superseded, conflicted, or rejected under a tenant/contact
  semantic lock. A unique partial index prevents duplicate active semantic
  keys, an unresolved conflict is excluded from active retrieval, and an exact
  completed state-run retry replays its stored result without applying
  candidates again.
- The fenced `post-turn` transaction incrementally updates the bounded
  deterministic conversation summary, writes audit/outbox records, and stores a
  content-safe decision trace. Terminal AgentRun failures skip state work;
  exhausted policy-1 post-turn work records a sanitized failed state run.
- The pure `kernel.state.phase3.v1` evaluation adapter covers explicit channel
  extraction, false-precision denial, Memory creation/reinforcement,
  repeated-evidence deduplication, correction/supersession, weak and restricted
  rejection, and equal-strength conflict without database or external side
  effects.

### Phase 4 reliable internal actions

- Migration `0031_agent_actions.sql`, tool-registry version 2, and published
  configuration version 6 add the low-risk internal `crm.create_task@1` action;
  configuration version 5 and registry version 1 remain executable rollback
  snapshots.
- Production actions pass through one closed `ToolExecutor` path for current
  authorization, trusted-scope/schema checks, durable exact-input identity,
  bounded timeout/retry policy, output validation, and structured outcomes.
- Exact retries replay one authoritative result without another CRM task;
  changed input conflicts, concurrent calls do not race a duplicate, and an
  ambiguous write is held for reconciliation instead of retried.
- Task, CRM change, audit/outbox, and terminal tool evidence commit atomically
  under the worker fence. Generic traces expose bounded hashes, decisions,
  attempts, and references without raw task/customer content.
- The deterministic planner accepts only explicit follow-up/create-task forms.
  It does not infer assignment, due time, notification, or scheduling, and no
  external action is available.

### Phase 5 release evaluation

- Scenario schema `1.0` captures deterministic fixtures, ordered steps,
  expected and forbidden behavior, subsystem dimensions, weighted scoring,
  hard-failure codes, semantic rubrics, fixed seeds, timeouts, and repetitions.
- Report schema `2.0` records the Git source identity, the actual PostgreSQL
  `server_version` and pgvector `extversion` observed through the authorized
  evaluation connection, plus exact Agent configuration, fake-model, Context,
  Memory, Knowledge, embedding, reranker, Tool, fixture, and judge versions.
- A constrained deterministic trace-evidence judge scores task success,
  groundedness, uncertainty handling, and conversation quality only from
  allowlisted response/observation evidence.
- Separate CRM, Memory, RAG, Context, Tools, and Agent metrics include
  assertion-family rates, weighted scenario scores, semantic scores,
  measurements, and repeated-run stability. Structured failure attribution
  retains critical hard failures without averaging them away.
- The current `kernel-smoke` suite version `8` contains 32 scenarios and
  executes 46 deterministic runs, with 510 passing assertions and 36 passing
  semantic judgements. Its eight Phase 5 scenarios account for 18
  runs: eight repeated cross-subsystem runs,
  four repeated unsupported-fact rejection runs, adversarial tenant/permission
  filtering, false action success after tool denial, a multi-turn
  Memory-to-Context-to-Tool flow, stale/archived Knowledge exclusion, human
  takeover suppression, and an unapproved high-risk external action held for
  human approval. Four Phase 9 scenarios add six runs for semantic-only recall,
  stable exact-term fusion, tenant/permission/stale filtering, and explicit
  lexical fallback when embeddings are unavailable. Those fixtures derive
  lexical and semantic lanes with the production scorer and deterministic
  embedding contract; they do not inject candidate scores. Their retrieval
  traces expose only the persisted run metadata, while governance and index
  coverage diagnostics remain assertion-only state.
  One Phase 12 channel scenario adds two runs across the signed ingress,
  application, PostgreSQL, job, worker, injected transport, and signed callback
  boundaries.
- `pnpm eval:smoke` compares the candidate with the committed, versioned
  baseline and rejects critical failures, score regression, missing/low
  subsystem scores, budget excess, suite drift, removed/changed scenarios, or
  criticality downgrade.
- The kernel smoke writes canonical, redacted evidence atomically to
  `evaluation/reports/kernel-smoke.evidence.json` (or an explicitly configured
  in-repository path), prints a concise result, and CI retains the artifact for
  14 days even when the gate rejects it.
- Baseline replacement is a separate test-only, explicitly authorized command
  that CI cannot run and that refuses a failing report.
- The Phase 10 scenario executes real HTTP admission, exact durable job/outbox
  processing, lease-fenced atomic publication, status polling, and PostgreSQL
  hybrid retrieval twice. Its private fixture is verified before mutation and
  fully removed afterward. The report contains only safe classifications,
  counts, hashes, and references—not its raw artifact, query, or canary.
- Candidate reports use `kernel-mvp-phase12+<source-revision>` and
  `phase12-twilio-sms-fixtures-v1`; Knowledge pipeline, embedding, and
  reranker fields retain their exact Phase 9 component identities.
- Baseline version `11` records the reviewed Phase 12 suite/build/count
  promotion. Its channel scenario uses an injected transport, covers signed admission,
  source/binding/worker authority, atomic replay-safe persistence, send-time
  policy, 429-only retry, ambiguous reconciliation, and signed monotonic
  callbacks, and emits content-safe evidence. It never uses live Twilio.
- `pnpm eval:live:model` is a separately authorized, capped stochastic suite.
  It is excluded from CI and never changes the deterministic baseline.

### Phase 6 product-dependency hardening

- A stable `/api/v1` surface exposes tenant-scoped contacts, conversations,
  messages, AgentRun status, and operational status independently of the
  internal harness. Raw AgentRun traces remain internal-only.
- Query-free product contracts reject all caller-supplied tenant selectors;
  the existing current-membership, tenant transaction, composite-key, forced
  RLS, and least-privilege role boundaries remain authoritative.
- Product lists are bounded and explicitly report `truncated=true` when the
  snapshot omits records; cursor pagination remains outside the local MVP.
- Development JWT and harness modes may bind only to loopback. The server adds
  conservative no-cache/browser security headers, closed error envelopes,
  Bearer challenges, server-generated request/trace headers, explicit socket
  and body limits, a concurrency bulkhead, and bounded process-local principal
  read/write limits.
- Runtime lifecycle is explicit from `STARTING` through `READY`, `DRAINING`,
  and `STOPPED`/`FAILED`. Readiness leaves service before shutdown, new business
  work is rejected while draining, and worker/API shutdown uses configured
  deadlines.
- Successful requests and worker ticks emit content-safe structured records.
  Authenticated `/metrics` exposes bounded-cardinality request/latency series,
  while tenant-scoped operations status adds active/dead work counts and
  oldest-work timestamps.
- Workers claim one durable record immediately before its handler instead of
  aging later leases behind a preclaimed batch. Migration
  `0032_product_dependency_hardening.sql` adds 64 KiB job/outbox payload limits
  and product/operations read indexes.

### Phase 7 federated identity and cursor pagination

- `AUTH_MODE=oidc` verifies provider-neutral access tokens against one exact
  HTTPS issuer, API audience, and explicitly configured JWKS URL. The verifier
  uses a closed asymmetric algorithm allowlist, required access-token type,
  bounded token lifetime/clock tolerance, and bounded JWKS timeout, cooldown,
  and cache age.
- A verified token contributes only exact issuer, subject, and signed workspace
  identity candidates. The kernel ignores token roles, permissions, internal
  IDs, and principal type, maps issuer/subject through existing forced-RLS IAM
  state, and rechecks current active membership, role, and permissions before
  admitting a request.
- Product contact, conversation, and message lists accept only `limit` and a
  versioned HMAC-authenticated `cursor`. Cursors are tenant/resource-bound and
  message cursors are conversation-bound; invalid or tampered cursors fail
  closed.
- Every list response retains `truncated` and adds required nullable
  `nextCursor`. Contacts walk by creation time/ID, conversations by descending
  update time/ID, and messages select newer-to-older pages while returning each
  page chronologically.
- Cursor signing supports one current and one optional previous secret for a
  bounded rotation overlap. Pagination is a live read-committed view, not a
  materialized snapshot or total count.
- Phase 7 reuses schema version 32: the existing external-subject IAM mapping,
  membership/RLS boundary, and contact/conversation/message timeline indexes
  already support the new paths. No empty phase-number migration is added.
- OIDC and pagination close product-entry contracts without enabling
  production. The kernel stays loopback-only, uses the fake model and local
  adapters, and rejects production boot until the remaining ingress,
  distributed-control, provider, delivery, retention, and recovery gates are
  separately implemented and evidenced.

### Phase 8 model gateway and durable attempt policy

- Every database-backed model call goes through a provider-neutral,
  single-attempt gateway that requires the composed provider/model, validates
  exact request/response contracts, bounds serialized bytes, text, tool
  definitions/calls/arguments and usage, and enforces an abortable deadline.
  Malformed, oversized, or disallowed requests never reach the adapter or
  repair path; they are classified safely as `INVALID_REQUEST` and fail the
  run as `AGENT_INVALID_MODEL_REQUEST`.
- The gateway trusts neither adapter duration nor error text: duration is
  measured locally, declared failures map to closed safe classifications, and
  unknown exceptions become non-retryable internal failures. The closed code
  policy caps retry authority and an adapter may veto, but never elevate, a
  retry. It never retries inside the adapter boundary.
- Agent Runtime owns the immutable AgentRun-wide retry and invalid-output
  repair budgets. Only normalized transient failures retry; invalid responses
  receive one fixed repair instruction. Every physical failure commits under
  the job and AgentRun fences before another attempt begins. Retry admission is
  rechecked with PostgreSQL time in that transaction, reserving backoff, the
  lease margin, and a 100 ms invocation window before its counter/event commit.
  Worker drain cancels calls and backoff without starting another adapter
  attempt.
- Model-call, tool-call, total-step, and run-duration limits terminalize with
  fenced `LIMIT_REACHED` event/audit/outbox evidence. A late valid model
  response is recorded but cannot cause an output action. Tool Runtime keeps
  its registered timeout cap and lowers it to the remaining run/job window;
  duration is rechecked after tool execution and context refresh.
- Migration `0033_model_gateway_attempt_policy.sql` distinguishes monotonic
  physical attempts from logical model steps, adds durable retry/repair
  counters, hashes bounded provider invocation IDs, bounds normalized
  usage/error evidence, and advances exact schema compatibility to 33.
- Raw prompts, context, tool results, responses, provider payloads, exceptions,
  and provider invocation IDs are not stored in model-attempt rows. The
  permission-projected internal trace exposes normalized attempt identity,
  hashes, status, usage, duration, and safe failure metadata only.
- The gateway rejects a tool-call ID already represented in request tool
  results, so normal AgentRun execution never reaches exact-ID replay. The Tool
  Runtime executor retains same-ID/same-semantics replay as a defensive
  idempotency path for other trusted callers. A worker check plus a unique
  database index prevents the same tool name and canonical arguments from
  gaining a second durable identity under a changed ID.
- Escalation preserves a bounded reason in normalized evidence and atomically
  hands the conversation to a human with automation off; no model response is
  emitted.
- The default composition remains `fake`/`scripted-phase1` and performs no
  network or billed provider call. Phase 11 adds a separately guarded OpenAI
  composition without weakening this default or the production boot guard.

### Phase 9 tenant-safe hybrid Knowledge retrieval

- Every admitted AgentRun snapshots a Knowledge retrieval policy. Version 1
  retains the immutable lexical path; version 2 activates the hybrid pipeline,
  and unsupported or reconfigured snapshots fail closed at worker
  re-attestation.
- `durbash-local-hash-embedding-v1` deterministically creates normalized
  96-dimensional query and chunk vectors without network access. An idempotent
  owner-maintenance indexer persists exact model, dimension, and content-hash
  identity; app runtime has no embedding-table access and the worker's direct
  table ACL is read-only. Phase 10 publication adds only a separate
  lease-fenced vector-insert capability.
- Lexical and exact pgvector semantic lanes apply the workspace, Agent/base
  assignment, active base/source, explicit current `READY` version, and
  embedding-space predicates before candidate limits. Their eligible set,
  exact embedding coverage, and rankings derive from one PostgreSQL statement
  and MVCC snapshot, so concurrent governance changes cannot mix lane state.
  No approximate vector index is installed in the bounded MVP.
- `rrf-k60-v1` unions and deduplicates both lanes with stable tie ordering, and
  `phase9-evidence-reranker-v1` records the lexical, semantic, fusion, and final
  signals used for selection. Structured claim conflicts remain explicit.
- Provider or compatible-index unavailability takes the legacy lexical path and
  records `LEXICAL_FALLBACK` with a closed failure code. It never substitutes a
  zero vector, mixes embedding spaces, or silently reports a hybrid decision.
- Migration `0034_phase9_hybrid_knowledge_retrieval.sql` adds forced-RLS
  embedding storage, immutable AgentRun policy snapshots, and complete
  run/candidate version and selection-threshold evidence, and advances exact
  schema compatibility to 34. Published Agent configuration version 7 activates
  policy 2; version 6 is the rollback snapshot.
- Similarity is relevance evidence only. Current structured approved evidence,
  Context authority rules, and Tool/CRM checks remain the independent action
  boundary.

### Phase 10 governed asynchronous Knowledge ingestion

- The product API admits `TEXT`, `MARKDOWN`, `PDF`, and `MANUAL_FAQ` sources
  behind current `knowledge:write` permission and tenant membership. It stores
  immutable source governance, a bounded raw artifact, a non-retrievable
  document version, an ingestion trace, and an identity-only durable job in one
  transaction.
- Canonical processing replay is fixed by source ID, raw artifact SHA-256, and
  `phase10-governed-ingestion-v1`. Exact recovery reuses one ingestion/version;
  changed idempotency input conflicts instead of creating ambiguous state.
- The local worker extracts source-specific provenance, applies the versioned
  NFKC normalizer and structural chunker, records instruction-like-pattern
  counts as diagnostics only, and creates exact
  `durbash-local-hash-embedding-v1` 96-dimensional chunk vectors. Source text
  always remains untrusted data.
- A 512 KiB artifact ceiling, 100-page PDF ceiling, 1,048,576-character
  extracted-text ceiling, 4,096-section ceiling, and 512-chunk ceiling bound
  processing. Encrypted, malformed, password-protected, image-only, and
  OCR-only PDFs fail closed; OCR is not implemented.
- Processed content, chunks, embeddings, provenance, previous-version archival,
  `current_document_version_id`, monotonically increasing
  `corpus_generation`, and `READY` evidence commit atomically under the current
  job owner/version/expiry fence. Retrieval sees the old complete version or
  the new complete version, never a partial ingestion.
- Migration `0035_phase10_governed_knowledge_ingestion.sql` adds the database
  artifact adapter, durable ingestion lifecycle/events, explicit current
  pointer and corpus generation, immutable governance/version checks, narrow
  admission and worker capabilities, and schema compatibility 35.
- The artifact adapter is PostgreSQL `bytea` for the local deterministic MVP.
  Hosted providers, remote crawling, production object storage, OCR, retrieval
  caching, ANN indexing, production ingress, and production boot remain out of
  scope.

### Phase 11 controlled OpenAI live provider

- `fake`/`scripted-phase1` remains the seed, local-development, deterministic
  evaluation, and CI default. Live egress requires `ALLOW_LIVE_LLM=true`, an
  explicit data-egress acknowledgment, project, region, retention declaration,
  and one exact pinned GPT-4.1 non-reasoning snapshot.
- OpenAI mode rejects the combined process. API and worker must be separate;
  only the worker receives `OPENAI_API_KEY`, while the API receives the
  provider/model identity needed to reject an active Agent configuration
  mismatch before it creates a message, AgentRun, or job.
- Each non-streaming Responses API invocation sets `store: false`, disables SDK
  retries, parallel tool calls, and provider truncation, forwards the abortable
  deadline, rejects redirects, and bounds the raw response before parsing. Tool
  names are safely aliased and stateless continuation preserves exact calls.
- Per-process concurrency, request/output-token windows, and a circuit breaker
  reject excess work without in-memory queuing. They reset on restart and are
  not distributed quotas, tenant billing controls, or provider budget limits.
- Provider observations and durable attempt evidence contain only safe
  configuration identities, decisions, durations, token counts, hashes, and
  closed failure codes. They exclude prompts, Context, tool values, responses,
  raw provider payloads, credentials, and unhashed provider invocation IDs.
- The retention setting is an operator declaration, not provider-account
  attestation. Operators must verify the selected project under OpenAI's
  current [data controls](https://developers.openai.com/api/docs/guides/your-data);
  `store: false` does not itself disable abuse-monitoring retention.
- Phase 11 reuses schema 35. Production boot and non-loopback binding remain
  disabled.

### Phase 12 guarded Twilio SMS channel

- `CHANNEL_PROVIDER=disabled` remains the local, combined-process, CI, and
  deterministic-evaluation default. Twilio requires explicit live-channel and
  data-egress acknowledgments, `PHASE1_ENABLED=true`, and separate `api` and
  `worker` processes; combined `all` mode is rejected.
- The API retains only `TWILIO_WEBHOOK_AUTH_TOKEN` and exposes the dedicated
  signed form routes `/webhooks/v1/twilio/sms/inbound` and
  `/webhooks/v1/twilio/sms/status/{deliveryAttemptId}`. The worker retains only
  a restricted Twilio API key SID/secret plus the binding service-principal ID
  for outbound Messages API requests. Ambient generic Twilio credential
  aliases are scrubbed.
- The webhook signature is checked against the exact configured canonical
  HTTPS URL before normalized provider data reaches tenant persistence.
  For new inbound work, Account SID plus destination business number must
  resolve a server-owned active workspace/binding; the source number must
  already be an active pre-provisioned contact address. Provider input never
  chooses a tenant, and unknown contacts are not created. The
  Bearer-authenticated product `/messages` route remains `LOCAL`-only and cannot
  inject an SMS Message or AgentRun; signed provider ingress is the only SMS
  admission path.
- An admissible inbound text commits its deduplicated provider receipt,
  deterministic SMS conversation, Message, ownership decision, AgentRun/job
  when allowed, audit, and event evidence atomically before reasoning. Exact
  replay cannot create another message or run; media is rejected.
- Agent finalization persists the outbound Message as `PENDING`, one delivery
  attempt/event, and an identity-only `conversation.sms.deliver` job on the
  credential/principal-partitioned
  `channel-delivery.twilio-sms.<partition-hash>` queue family. SMS transport is
  not an outbox handler; domain outbox events continue to use local capture.
- The delivery worker rechecks the current job lease, binding, ownership,
  automation, contact-address status, consent, and opt-out immediately before
  send. Its `SERVICE`/`API_KEY` actor must equal the binding service principal,
  and the configured Account/API-key SIDs must match the binding references;
  mismatch is durably `SUPPRESSED`. Empty or over-8192-byte SMS output is also
  suppressed before any network call. Only an authoritative HTTP 429 may retry
  within the attempt ceiling; other explicit 4xx responses fail permanently.
  HTTP 408, every 5xx, timeout, crash after possible dispatch, oversized
  response, or malformed success becomes `RECONCILIATION_REQUIRED` and is never
  blindly resent.
- Provider acceptance means `SENT`, not `DELIVERED`. Signed, deduplicated
  callbacks apply a monotonic `SENT`/`DELIVERED`/`READ` or terminal failure
  transition and cannot regress later state. The attempt ID in the callback
  path is only a locator: the exact-URL signature plus account, binding,
  address, and provider-identity checks remain mandatory. Callback `To` is
  optional because Twilio can vary status fields; an omitted value uses the
  locked attempt graph, while a supplied value must match its contact address.
  A valid callback can
  attach the provider Message SID after a lost send response. A disabled
  binding blocks new inbound/send work but remains locatable for such an
  authenticated historical receipt. Because Twilio receives the callback URL
  only in the provider request sent after durable `SENDING`, a signed callback
  against `PENDING` is ignored without changing state or attaching its SID. Raw
  forms/responses, customer content, unsafe provider errors, and credentials
  are excluded from reliability and observability evidence.
- Migration `0036_twilio_sms_channel.sql` advances exact schema compatibility
  to 36 with forced-RLS channel bindings, pre-provisioned contact addresses,
  provider receipts, delivery attempts, and append-only delivery events.
  Production boot, non-loopback binding, and unreviewed tunnel/proxy exposure
  remain disabled.

The canonical fixture accepts:

> My budget can go up to ₹70 lakh if it is close to the metro. Can we view
> WT-102 this Sunday?

The slice persists the explicit budget through the CRM tool, checks the seeded
authoritative viewing policy/availability, returns deterministic offered slots,
and states that nothing was scheduled. It does not perform a real booking.

## Start locally

Prerequisites are Node.js 24, pnpm 11.23.0 through Corepack, Docker, and Docker
Compose v2.

```bash
corepack enable
corepack prepare pnpm@11.23.0 --activate
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
pnpm auth:token
pnpm dev
```

The API runs at `http://localhost:3000` and the internal harness at
`http://localhost:5173`. Paste the generated token into the harness. The
workbench uses the seeded contacts and conversations; submit the canonical
message there and watch its AgentRun reach a terminal state. Seed configuration
version 7 activates context policy 2, Knowledge retrieval policy 2, state
policy 1, and tool-registry version 2, so new runs expose their FAST/DEEP
context decisions, hybrid retrieval evidence, reliable internal tool actions,
and separately completed post-turn state decisions in the permission-projected
trace.

The relevant local flags are:

| Setting                     | Local default | Effect                                                                 |
| --------------------------- | ------------- | ---------------------------------------------------------------------- |
| `PHASE1_ENABLED`            | `true`        | Composes current product services and application job handlers.        |
| `INTERNAL_HARNESS_ENABLED`  | `true`        | Registers `/internal/*` and local CORS; `/api/v1` remains independent. |
| `KERNEL_PROCESS_MODE`       | `all`         | Runs API and worker together; `api` and `worker` split the processes.  |
| `KERNEL_WORKER_ENABLED`     | `true`        | Claims foundation, Agent, post-turn, and Knowledge-ingestion jobs.     |
| `OUTBOX_DISPATCHER_ENABLED` | `true`        | Dispatches outbox rows to the local-capture handlers.                  |
| `CHANNEL_PROVIDER`          | `disabled`    | Disables transport; guarded `twilio_sms` requires split processes.     |
| `LLM_PROVIDER`              | `fake`        | Uses deterministic fake; guarded `openai` requires split processes.    |

Phase 7 keeps `AUTH_MODE=dev_jwt` as the local default. OIDC mode requires
`OIDC_ISSUER`, `OIDC_AUDIENCE`, and `OIDC_JWKS_URL`, plus the bounded verifier
settings documented in the
[Phase 7 runbook](docs/runbooks/phase7-federated-identity-and-pagination.md).
The API cursor signer uses a dedicated `API_CURSOR_SECRET` of at least 32
UTF-8 bytes and may accept one `API_CURSOR_PREVIOUS_SECRET` during a coordinated
rotation. Neither API authentication nor cursor secrets belong in a worker
process.

Phase 8's attempt timeout, lease safety margin, retry backoff, and
request/response/tool bounds are configured through the `LLM_*` settings in
[`.env.example`](.env.example). Provider retries and invalid-output repairs are
separate immutable AgentRun limits, not environment switches. See the
[Phase 8 model-gateway runbook](docs/runbooks/phase8-model-gateway.md) before
changing any bound or applying migration 0033; every older worker must be
drained first.

Phase 11 keeps fake as the default and permits OpenAI only through separate API
and worker processes. The API never retains `OPENAI_API_KEY`; live mode requires
explicit egress, project, region, retention, and pinned-model configuration plus
a matching active immutable Agent configuration. See the
[Phase 11 controlled-provider runbook](docs/runbooks/phase11-controlled-openai-provider.md)
before publishing a live Agent configuration or running the separately capped
`pnpm eval:live:model` suite. The paid evaluation command reads only its
process environment and deliberately ignores the repository `.env`.

Phase 12 keeps external messaging disabled by default. Twilio SMS requires
separate API/worker processes, explicit channel/data-egress authorization, an
exact Account SID and canonical callback base, and process-specific webhook or
outbound credentials. Each worker also requires the exact binding
`TWILIO_SERVICE_PRINCIPAL_ID`; its Account SID, API-key SID, and principal form
the content-safe delivery-queue partition. `TWILIO_MAX_OUTBOUND_ATTEMPTS` cannot
exceed `JOB_MAX_ATTEMPTS`, and the final infrastructure claim terminalizes a
retryable provider rejection instead of stranding a `PENDING` message. The
Twilio invocation timeout must leave at least 1000 ms
inside both `JOB_LEASE_MS` and the fixed 30-second delivery-job timeout for the
fenced result write. Applying migration 0036 requires draining all schema-35
processes first. See the
[Phase 12 Twilio SMS runbook](docs/runbooks/phase12-twilio-sms-delivery.md)
before provisioning a binding, configuring a callback, enabling delivery, or
handling an ambiguous send. This phase does not authorize public ingress; do
not expose the loopback kernel through a tunnel or proxy.

Phase 9 has no mutable embedding feature flag. The seed indexes its governed
chunks atomically, and `pnpm db:knowledge:index` idempotently indexes chunks
added later through the owner-maintenance path. See the
[Phase 9 hybrid-retrieval runbook](docs/runbooks/phase9-hybrid-knowledge-retrieval.md)
before applying migration 0034, rebuilding an embedding space, or rolling new
runs back to configuration version 6.

Phase 10 has no mutable ingestion or publication bypass. Drain every older API
and worker before applying schema 35, then run the catalog, integration,
security, Phase 9 retrieval, and Phase 10 durable-ingestion evaluation gates
before restarting.
See the
[Phase 10 governed-ingestion runbook](docs/runbooks/phase10-governed-knowledge-ingestion.md)
for source bodies, polling, retry/dead-letter diagnosis, and recovery. The
worker job carries artifact identity only; never add source content to its
payload or operational logs.

Phase 2 and Phase 3 selection is stored in immutable published agent
configuration, not in an environment flag. Do not add a mutable
`STATE_POLICY_ENABLED` shortcut around the AgentRun snapshot.

Job/outbox polling, leases, retry limits, backoff, batching, and drain timeout
are configurable through the `JOB_*`, `OUTBOX_*`, and
`WORKER_DRAIN_TIMEOUT_MS` settings documented in
[`.env.example`](.env.example).
Phase 6 HTTP admission, timeout, shutdown, principal-rate, and metrics settings
are documented in the
[Phase 6 hardening runbook](docs/runbooks/phase6-hardening.md).

## HTTP surface

Unauthenticated local health routes:

- `GET /health/live`
- `GET /health/ready`

Provider-authenticated channel routes, registered only when guarded Twilio SMS
is composed:

- `POST /webhooks/v1/twilio/sms/inbound`
- `POST /webhooks/v1/twilio/sms/status/{deliveryAttemptId}`

These routes do not accept product Bearer or tenant selectors. They require a
bounded form body and valid `X-Twilio-Signature` for the exact canonical URL.
The delivery-attempt path ID is a locator, not authorization; callbacks also
must match the configured account, server-owned binding, contact address, and
provider identity. The loopback-only host guard remains in force.

Versioned product dependency routes:

- `GET /api/v1/contacts`
- `GET /api/v1/contacts/:contactId`
- `GET /api/v1/conversations`
- `GET /api/v1/conversations/:conversationId`
- `POST /api/v1/conversations`
- `GET /api/v1/conversations/:conversationId/messages`
- `POST /api/v1/conversations/:conversationId/messages`
- `GET /api/v1/agent-runs/:agentRunId`
- `POST /api/v1/knowledge/sources`
- `POST /api/v1/knowledge/sources/:sourceId/versions`
- `GET /api/v1/knowledge/ingestions/:ingestionId`
- `GET /api/v1/operations/status`
- `GET /metrics` when `METRICS_ENABLED=true`

The product `POST /api/v1/conversations/:conversationId/messages` route admits
`LOCAL` conversations only. It cannot be used to bypass signed provider ingress
for an SMS conversation.

The three product list routes accept only `limit` and `cursor`; all other
product query parameters remain closed. Their responses include nullable
`nextCursor`, which is non-null exactly when `truncated=true`. Internal list
routes remain query-free and return `nextCursor: null`.

Phase 0 internal routes:

- `GET /internal/whoami`
- `GET /internal/agents`
- `GET /internal/agents/:agentId`
- `GET /internal/foundation/status`
- `POST /internal/foundation/probe`

Agent/conversation runtime routes:

- `GET /internal/contacts`
- `GET /internal/contacts/:contactId`
- `GET /internal/conversations`
- `GET /internal/conversations/:conversationId`
- `POST /internal/conversations`
- `GET /internal/conversations/:conversationId/messages`
- `POST /internal/conversations/:conversationId/messages`
- `GET /internal/agent-runs/:agentRunId`
- `GET /internal/agent-runs/:agentRunId/trace`

Every registered `/internal/*` operation requires a valid Bearer token and its
declared permissions. The write routes also require an `Idempotency-Key`
header. Tenant authority is derived from the verified credential and active
database membership, never from a request header, query, path, body, model
argument, or retrieved document.

Every registered `/api/v1/*` operation and `/metrics` handler is also
authenticated and authorized; validation, overload, lifecycle, and unknown-route
rejections may occur before authentication. Only health handlers are
unauthenticated. Product business routes require `PHASE1_ENABLED=true` but not
the harness. Product routes deliberately omit the raw `/trace` projection.

See the [Phase 1 canonical-flow runbook](docs/runbooks/phase1-canonical-flow.md)
for request bodies and expected business state, the
[Phase 2 context-intelligence runbook](docs/runbooks/phase2-context-intelligence.md)
for planner operation, trace interpretation, rollout, and rollback, and the
[Phase 3 state-intelligence runbook](docs/runbooks/phase3-state-intelligence.md)
for state-policy activation, lifecycle decisions, traces, acceptance matrix,
and rollback, and the
[Phase 4 agent-actions runbook](docs/runbooks/phase4-agent-actions.md) for tool
policy, replay/reconciliation operations, trace checks, and release gates. See
the [Phase 5 kernel-evaluation runbook](docs/runbooks/phase5-kernel-evaluation.md)
for scenario authoring, evidence interpretation, regression diagnosis, and the
guarded baseline-update procedure, and the
[Phase 6 hardening runbook](docs/runbooks/phase6-hardening.md) for product API,
overload, metrics, backlog, and graceful-drain operations, and the
[Phase 7 federated-identity and pagination runbook](docs/runbooks/phase7-federated-identity-and-pagination.md)
for OIDC trust configuration, identity mapping, cursor traversal, signing-key
rotation, and failure handling, and the
[Phase 8 model-gateway runbook](docs/runbooks/phase8-model-gateway.md) for
model-attempt configuration, schema rollout, evidence interpretation, failure
triage, and recovery, and the
[Phase 9 hybrid-retrieval runbook](docs/runbooks/phase9-hybrid-knowledge-retrieval.md)
for embedding indexing, retrieval evidence, fallback triage, and rollback, and
the
[Phase 10 governed-ingestion runbook](docs/runbooks/phase10-governed-knowledge-ingestion.md)
for asynchronous source admission, publication evidence, failure triage, and
recovery, and the
[Phase 11 controlled-provider runbook](docs/runbooks/phase11-controlled-openai-provider.md)
for provider activation, process isolation, evaluation, incident handling, and
fake restoration, and the
[Phase 12 Twilio SMS runbook](docs/runbooks/phase12-twilio-sms-delivery.md)
for channel provisioning, signed ingress, delivery operation, reconciliation,
and rollback.

## Verify

With PostgreSQL running, migrated, seeded, and audited:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
pnpm --filter @durbash/harness test:e2e
pnpm build
pnpm audit --prod --audit-level high
```

The combined deterministic kernel evaluation includes Phase 0 and Phase 10
scenarios that mutate dedicated local fixtures and therefore require
command-local authorization. The Phase 2-5 adapters themselves use isolated
deterministic state. The command loads the committed baseline and exits
successfully only when the report passes and the Phase 5 release gate accepts
it:

```bash
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
```

Do not persist `ALLOW_KERNEL_EVALUATION_MUTATIONS=true` in `.env`. See the
[Phase 5 evaluation runbook](docs/runbooks/phase5-kernel-evaluation.md),
[clean-clone setup](docs/runbooks/clean-clone.md),
[database guide](database/README.md),
[worker runbook](docs/runbooks/outbox-and-jobs.md),
[causal execution ADR](docs/adrs/0006-causal-and-fenced-agent-run-execution.md),
[evidence-gating ADR](docs/adrs/0007-evidence-gated-context-tools-and-memory.md),
[context-intelligence ADR](docs/adrs/0008-deterministic-context-intelligence.md),
[state-intelligence ADR](docs/adrs/0009-deterministic-state-intelligence.md),
[reliable-actions ADR](docs/adrs/0010-reliable-internal-agent-actions.md),
[evaluation release-evidence ADR](docs/adrs/0011-evaluation-as-release-evidence.md),
[product-dependency hardening ADR](docs/adrs/0012-product-dependency-hardening.md),
[federated identity and cursor pagination ADR](docs/adrs/0013-federated-identity-and-cursor-pagination.md),
[model gateway and durable attempt-policy ADR](docs/adrs/0014-model-gateway-and-durable-attempt-policy.md),
[hybrid Knowledge retrieval ADR](docs/adrs/0015-hybrid-knowledge-retrieval.md),
[governed asynchronous Knowledge ingestion ADR](docs/adrs/0016-governed-asynchronous-knowledge-ingestion.md),
[controlled OpenAI provider ADR](docs/adrs/0017-controlled-openai-live-provider.md),
[controlled Twilio SMS ADR](docs/adrs/0018-controlled-twilio-sms-channel.md),
[Phase 1 threat model](docs/security/phase-1-threat-model.md),
[Phase 3 threat model](docs/security/phase-3-threat-model.md),
[Phase 4 threat model](docs/security/phase-4-threat-model.md),
[Phase 5 threat model](docs/security/phase-5-threat-model.md),
[Phase 6 threat model](docs/security/phase-6-threat-model.md),
[Phase 7 threat model](docs/security/phase-7-threat-model.md),
[Phase 8 threat model](docs/security/phase-8-threat-model.md),
[Phase 9 threat model](docs/security/phase-9-threat-model.md),
[Phase 10 threat model](docs/security/phase-10-threat-model.md),
[Phase 11 threat model](docs/security/phase-11-threat-model.md), and the
[Phase 12 threat model](docs/security/phase-12-threat-model.md) for detail.

## MVP boundary

The MVP remains local by design. It has a stable product-dependency API, an
OIDC/JWKS verifier contract, complete signed cursor traversal, and a
bounded provider-neutral model-attempt contract, but no internet-facing
customer deployment, selected/operated production IdP, workload identity,
trusted TLS ingress, production model provider, external tool integration,
actual viewing scheduler, human approval UI, billing, distributed
rate limiting, multi-region operation, or public deployment. The default model
is still the in-process scripted fake and makes no network call. Phase 11's
explicitly enabled OpenAI path is a controlled local experiment; its small live
suite and durable attempts are not production-provider evidence. Phase 12's
explicitly enabled Twilio SMS path is a controlled text transport with
pre-provisioned identities and durable receipt/delivery evidence; the
loopback-only guard prevents it from serving as public provider ingress. HTTP
and model concurrency/rate/circuit controls are process-local containment, not
fleet-wide abuse protection, billing, or customer quotas. Stateless tokens
have no introspection or proof-of-possession, and paginated reads are
live/read-committed rather than materialized snapshots. Knowledge retrieval
uses local PostgreSQL full-text search plus exact pgvector search over a
deterministic feature-hash embedding;
this validates the hybrid contract and tenant boundary but not production
semantic quality or corpus-scale performance. Knowledge ingestion uses local
extractors and bounded PostgreSQL artifact bytes; it has no production object
store, OCR, hosted provider, crawler, cache, ANN index, retention/erasure
workflow, or corpus-scale processing evidence. The outbox handlers record
local capture rather than publishing to a broker or provider. Twilio SMS uses
a separate credential/principal-partitioned `channel-delivery.twilio-sms.*`
job; it does not turn domain-outbox completion into customer-delivery evidence.
Memory can be
promoted only by the closed
deterministic policy for runs that snapshot exactly `state_policy_version=1`;
policy 0 remains candidate-only. Production boot remains disabled: development
JWT stays loopback-only, and neither OIDC verification nor the guarded OpenAI
adapter closes the deferred production-control gates.
Phase 2 planning and Phase 3 extraction, consolidation, and summary maintenance
remain rule-based. LLM planning, LLM extraction/summarization, generalized
entity linking, model-generated context compression, and external actions
remain deferred. A production embedding model/provider, hosted-content egress
controls, corpus-scale/backfill indexing, model-space migration, ANN tuning,
and stochastic relevance gates are also deferred.
Phase 4 can create only an unassigned, no-due-time internal CRM task through
the closed `crm.create_task@1` contract; ambiguous writes require manual
reconciliation and every external business/tool action remains deferred. The
Phase 12 SMS capability transports conversation messages only; it does not
authorize scheduling, booking, campaigns, payments, or another tool action.
Phase 5 release evidence uses a scripted fake model, fixed fixtures, and a
deterministic trace-evidence judge. Its eight-run cross-subsystem scenario
proves adapter reproducibility, while four identical unsupported-fact runs make
persistent hallucination suppression observable. These repetitions do not
establish stochastic live-model quality. The opt-in Phase 11 live suite
measures bounded synthetic samples, latency, token use, and estimated cost
separately, without changing CI or the deterministic baseline; statistically
justified production thresholds remain deferred. Production use still
requires managed workload credentials and network controls, distributed
concurrency/rate/cost limits, external retention attestation, model lifecycle,
centralized telemetry, incident response, and provider-specific release
evidence.
