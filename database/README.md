# Phase 0-12 database

The loan-agency UI additionally uses migrations **0037–0038**, bringing the current
kernel artifact's required schema version to **38**. These add the independent
`loan` schema and migration-role catalog access. See
[loan workspace setup](../docs/runbooks/loan-ui-postgres.md). Existing phase
descriptions below retain the migration versions where those phases were introduced.

The `loan` schema stores one JSONB payload row per customer, application, campaign,
agent, template, document metadata record, funnel, task, and message, with generated
reporting columns and tenant-composite foreign keys. Separate join tables constrain
campaign leads/documents and follow-up template references. A stable revision row
serializes atomic workspace saves and rejects stale writers. Forced RLS applies to
every loan table; the application role has scoped access and the worker role has
none. The standard catalog audit includes these tables.

The local `loan-workspace.sql` seed grants the development human memberships
`loan:read`/`loan:write`. It inserts no customer or campaign data. Loan UI persistence
does not enqueue jobs or synchronize these records into runtime CRM/conversation
tables. Actual file bytes and production hosting are separate integrations.

PostgreSQL 18 is the source of truth for the kernel foundation, Phase 1
vertical slice, Phase 2 context-intelligence trace, Phase 3 deterministic state
lifecycle, Phase 4 reliable internal actions, Phase 6 product-dependency
hardening, Phase 7 federated-identity mapping and keyset pagination, Phase 8
durable model-provider attempt evidence, and Phase 9 deterministic hybrid
knowledge retrieval. Phase 10 adds governed asynchronous Knowledge ingestion,
immutable bounded artifacts, and lease-fenced current-version publication. The
local container uses the `pgvector/pgvector:pg18` image; Phase 9 and Phase 10
use its fixed-dimension vector type and exact cosine distance. Phase 11 reuses
the existing immutable Agent configuration, AgentRun snapshot, and durable
model-attempt structures; it adds no migration and keeps exact compatibility
at schema version 35. Phase 12 adds tenant-safe Twilio SMS bindings, normalized
provider receipts, message delivery state, durable attempts/events, and exact
schema compatibility at version 36.

## Roles

- `durbash_owner` is a non-login, non-superuser object owner.
- `durbash_migrator` is a non-owner login role that may explicitly assume the
  `durbash_owner` role while applying a migration.
- `durbash_app` and `durbash_worker` are non-owner, `NOBYPASSRLS` login roles.
  Phase 1 grants are capability-specific: the API admits conversations/runs,
  while the worker mutates bounded execution state and inserts follow-up jobs
  and outbox events without direct claim/update privileges on reliability
  tables.
- Only `durbash_worker` can execute the cross-tenant or exact-ID
  `SECURITY DEFINER` claim functions. All claim functions have
  `search_path=pg_catalog` and fully qualify application objects.

Local connection strings are:

```text
MIGRATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash
DATABASE_URL=postgres://durbash_app:durbash_app_dev@localhost:5432/durbash
WORKER_DATABASE_URL=postgres://durbash_worker:durbash_worker_dev@localhost:5432/durbash
```

The passwords are local defaults only. Deployments must inject distinct
secrets through `DURBASH_MIGRATOR_PASSWORD`, `DURBASH_APP_PASSWORD`, and
`DURBASH_WORKER_PASSWORD` when the cluster is initialized.

## Lifecycle

1. `docker compose up -d --wait postgres` initializes roles, locks down the
   database/public schema, and installs `vector` plus `pgcrypto`. Bootstrap does
   not apply application migrations or seed data.
2. The repository migration runner reads `database/migrations/0001_*.sql` in
   numeric order. It must use one connection and wrap each file plus its
   `platform.schema_migrations` insert in the same transaction. Applied files
   are immutable; the runner compares their SHA-256 checksums.
3. Development/evaluation environments apply `database/seeds/phase0.sql` and
   then `database/seeds/phase1.sql`. Both use fixed keys and are idempotent. The
   Phase 1 seed now publishes immutable configuration version 7 with context
   policy 2, knowledge-retrieval policy 2, state policy 1, and tool-registry
   version 2. Published version 6 remains the lexical-retrieval rollback
   snapshot. Phase 12 also seeds reserved, non-live Twilio Account/API-key SIDs,
   business numbers, and opted-in contact-address bindings for both workspaces;
   it stores no provider secret. The fixture deliberately reuses domain object
   UUIDs across two workspaces so tests exercise composite tenant keys and
   FORCE RLS rather than relying on globally unique identifiers for isolation.
4. Run `database/security/catalog-audit.sql` after migrations. It raises an error
   for unsafe role attributes, ownership drift, missing/weak RLS, non-composite
   tenant keys, cross-tenant foreign keys, PUBLIC privileges, unsafe/unlisted
   definer functions, or exact runtime-grant drift.

## Phase 1-4 module schemas

- `crm` owns contacts, typed field values, minimal opportunities, Phase 3 typed
  field candidates with terminal decision state, Phase 4 follow-up tasks, and
  an append-only change log.
- `conversation` owns local/SMS conversations, append-only messages,
  server-owned channel/contact-address bindings, normalized provider receipts,
  and outbound delivery attempts/events.
- `agent_runtime` owns bounded AgentRuns, transition events, normalized model
  invocation metadata, immutable state-policy snapshots, and one bounded
  state-processing lifecycle/decision trace per policy-1 run.
- `tool_runtime` owns authorized and replay-safe tool executions plus the
  append-only Phase 4 decision, reservation, attempt, and completion trace.
- `memory` owns curated memories, evidence, summaries, and post-turn candidates.
  Migration 0030 adds semantic keys/value hashes, entity references, policy and
  durability/sensitivity classifications, reinforcement metadata,
  supersession lineage, and the one-active-semantic-key constraint.
- `knowledge` owns governed sources, bounded immutable artifacts, immutable
  versions/chunks, versioned embeddings, ingestion lifecycle evidence, and
  retrieval traces. Phase 9 combines PostgreSQL full-text search with exact
  cosine similarity and records each lexical, semantic, fusion, and reranker
  signal. Phase 10 admits four local source types and publishes only one
  complete, explicit current version under the durable job fence.
- `context_engine` owns deterministic context builds and their selected or
  excluded items. Phase 2 persists execution path, planner/resolution trace,
  source usage, degradations, conflict outcomes, ranking signals, hashed fact
  values, deduplication identity, and supporting provenance. Model-facing
  context content is not returned by the trace API.

Every tenant table uses a workspace-leading composite primary key, carries
workspace-qualified foreign keys to other tenant tables, enables and forces
RLS, and has exactly one owner-maintenance policy plus one runtime tenant
policy. Trace/history tables receive append-only runtime grants wherever their
lifecycle permits it.

Migration `0030_state_intelligence.sql` also installs bounded AgentRun
`state_processing_status`/trace fields, `agent_runtime.state_processing_runs`,
and `crm.field_candidates`. The app role can project those traces; the worker
has only the candidate/state lifecycle writes required by the fenced post-turn
handler. The catalog audit includes both new tenant tables and their exact
grants.

Migration `0031_agent_actions.sql` adds workspace-scoped CRM tasks, immutable
tool execution policy snapshots, deterministic idempotency and result
metadata, guarded lifecycle transitions, and append-only execution events. The
API role receives read-only trace access; the worker receives only the bounded
task and execution lifecycle grants used by the canonical executor.

## Phase 6 product-dependency hardening

Migration `0032_product_dependency_hardening.sql` advances the kernel schema
compatibility version to 32. It adds and validates database trust-boundary
checks requiring both `infra.jobs.payload` and `infra.outbox_events.payload` to
have a JSON text representation of at most 65,536 bytes. The checks cover
existing rows before the migration commits and every later insert/update,
including a producer that bypasses the HTTP body limit through another
authorized application path. Large content must not be embedded in durable
work; a future external-content reference needs its own tenant, authorization,
integrity, retention, and deletion design.

The migration also adds:

- `contacts_product_timeline_idx` on
  `(workspace_id, created_at, contact_id)` for the stable product contact list;
- `conversations_product_timeline_idx` on
  `(workspace_id, updated_at DESC, conversation_id)` for the stable product
  conversation list;
- `jobs_workspace_status_age_idx` on
  `(workspace_id, status, available_at, created_at, job_id)`, restricted to
  active, failed, and dead-letter states; and
- `outbox_events_workspace_status_age_idx` on
  `(workspace_id, status, available_at, created_at, event_id)`, with the same
  bounded status family.

The product indexes preserve workspace as the leading key, and the reliability
indexes support tenant-scoped backlog counts/age without indexing terminal
success rows. Migration 0032 changes no table owner, runtime grant, composite
tenant key, foreign key, RLS policy, or worker-definer capability. Forced RLS,
transaction-local tenant context, and the exact worker lease fences remain the
authorization boundary; an index is never a tenant-isolation control.

Before applying migration 0032 to a database with retained work, count rows
whose `octet_length(payload::text)` exceeds 65,536 under the authorized owner
maintenance role. Any nonzero result is a deployment blocker requiring
producer/evidence review, not permission to truncate or delete the record.
After applying only through migration 0032, the database reports schema
version 32. The current kernel head includes migrations 0033 through 0035 and
therefore requires version 35. Applied migrations remain immutable and
checksum-verified.

## Phase 7 schema reuse

Phase 7 did not add a database migration, so the Phase 7 artifact remained at
schema version 32. The original IAM schema already provides the globally unique
`iam.principals(identity_provider, external_subject)` mapping, active
workspace memberships, principal/workspace lifecycle status, application-role
read grants, and forced RLS required by provider-neutral OIDC resolution.

After token signature, issuer, audience, type, algorithm, time, and signed
workspace validation, the narrow identity lookup sets the signed workspace
with a null principal in one transaction-local tenant context. It joins exact
issuer/subject to an active principal, active membership, and active workspace
as `durbash_app`; normal actor resolution then rechecks the mapped internal
principal and current membership in a second tenant transaction. Phase 7 adds
no owner/BYPASSRLS resolver, `SECURITY DEFINER` function, policy exception, or
runtime grant.

Keyset pagination also reuses existing indexes:

- `contacts_product_timeline_idx` from migration 0032 covers
  `(workspace_id, created_at, contact_id)`;
- `conversations_product_timeline_idx` from migration 0032 covers
  `(workspace_id, updated_at DESC, conversation_id)`; and
- `messages_conversation_timeline_idx` from migration 0016 covers
  `(workspace_id, conversation_id, sequence_number, message_id)`.

Cursor HMAC material is API configuration and is never stored in PostgreSQL.
Phase 7 therefore did not add an empty migration merely to mirror the phase
number.

## Phase 8 model-gateway attempt evidence

Migration `0033_model_gateway_attempt_policy.sql` advances kernel schema
compatibility to 33. It records the distinction between a logical model call
and each physical provider attempt without adding prompts, responses, provider
payloads, credentials, or raw provider request identifiers to PostgreSQL.

The migration adds nonnegative `provider_retry_count` and
`invalid_output_repair_count` fields to each AgentRun. Existing rows backfill
to zero. Each `agent_runtime.model_invocations` row gains a positive
`logical_invocation_number`, a positive one-based `attempt_number`, and an
optional `provider_invocation_id_hash`. Existing invocation rows become attempt
1 of their original invocation number. New uniqueness constraints preserve the
monotonic physical `invocation_number` identity while also allowing at most one
row for each `(workspace, AgentRun, logical invocation, attempt)` tuple.

Normalized `usage` remains a JSON object and is bounded to 8,192 bytes.
Normalized `error` remains nullable for successful invocations and a JSON
object for failed or timed-out invocations, with a 32,768-byte ceiling. A
provider invocation identifier may be stored only as a lowercase 64-character
SHA-256 hex digest; the raw identifier does not belong in durable evidence.

The unique `tool_executions_run_semantic_call_unique` index enforces one durable
record for the same tool name and canonical arguments hash in an AgentRun. It
complements, rather than replaces, the model tool-call ID and tool-execution
idempotency identities.

Migration 0033 changes no table owner, runtime grant, RLS policy, foreign key,
or worker-definer capability. Drain every pre-Phase-8 worker before applying
it: the new logical/attempt fields are mandatory, so an already-running older
worker cannot persist a model invocation after the migration. On a large
`tool_runtime.tool_executions` table, plan for the transaction-scoped unique
index build to take a write lock for the duration of the build.

Before applying migration 0033 to retained data, treat usage over 8,192 bytes,
error metadata over 32,768 bytes, or a duplicate
`(workspace_id, agent_run_id, tool_name, arguments_hash)` tuple as an evidence
integrity blocker; do not delete or truncate evidence merely to make the
migration pass. After applying it, run `pnpm db:audit` and confirm readiness
reports migration 33 with the expected runtime role before advancing to Phase 9.

## Phase 9 hybrid knowledge retrieval

Migration `0034_phase9_hybrid_knowledge_retrieval.sql` advances kernel schema
compatibility to 34. It snapshots `knowledge_retrieval_policy_version` on each
AgentRun and creates `knowledge.chunk_embeddings`, keyed by
`(workspace_id, chunk_id, embedding_model_version)`. Each immutable row carries
the provider-reported canonical-input SHA-256, the fixed dimension 96, and a
nonzero `public.vector(96)` value. The composite foreign key prevents a chunk
identity from crossing workspace boundaries.

Legacy embedding indexing runs as `durbash_owner`. `durbash_worker` has
tenant-scoped direct `SELECT` only, and `durbash_app` has no direct
embedding-table privileges. Phase 10 later adds only a lease-fenced definer
publication path for new-version vectors. The table enables and forces RLS with
the same exact owner and runtime policies as the other tenant relations. The
catalog audit verifies its types, checks,
composite key, foreign key, exact lookup index, RLS, and grants. It also rejects
HNSW or IVFFlat indexes on the shared tenant table; Phase 9 deliberately uses
exact cosine search so one tenant cannot affect another tenant's approximate
recall.

Retrieval runs now record the actual `LEXICAL`, `HYBRID`, or
`LEXICAL_FALLBACK` strategy; pipeline/model/dimension/query-hash identities;
the caller's nonnegative minimum-score threshold; bounded lexical, semantic,
and merged counts; and fusion/reranker versions. Historical policy-1 rows may
retain a null threshold, while every policy-2 run must persist one.
Candidate rows retain their final rank and score while adding nullable
lexical/semantic lane signals plus a nonnegative fusion score. Migration 0034
backfills existing evidence as policy-1 lexical retrieval without inventing
semantic provenance. A closed identity constraint binds policies 1 and 2 to
their exact pipeline, embedding, fusion, and reranker versions; a future policy
therefore requires an explicit migration.

Drain pre-Phase-9 API and worker processes before applying migration 0034. Old
admission code would default the new AgentRun snapshot to policy 1, and old
retrieval writers omit the now-required lane counts and version identities.
Deploy schema 34 and Phase-9-capable code with config version 6 still active,
finish and verify the owner-run embedding backfill, then activate version 7.

The deterministic seed publishes immutable config version 7 with knowledge
retrieval policy 2. The seed runner indexes every seeded chunk with
`durbash-local-hash-embedding-v1` in the same transaction before commit, so the
active config and its vectors become visible atomically. Re-running the indexer
is idempotent; an existing row with a conflicting hash or dimension is an
integrity failure. Roll back runtime behavior by activating config version 6;
do not rewrite or delete versioned embedding or retrieval evidence.

## Phase 10 governed asynchronous Knowledge ingestion

Migration `0035_phase10_governed_knowledge_ingestion.sql` advances exact kernel
schema compatibility to 35. It extends the closed source-type check to `TEXT`,
`MARKDOWN`, `PDF`, and `MANUAL_FAQ` and makes source authority, audience,
effective window, explicit `current_document_version_id`, and monotonically
increasing `corpus_generation` first-class database state. Source identity and
governance are immutable to runtime roles; an archived source cannot be
reactivated by editing the row.

The Phase 10 `audience` array is descriptive provenance, not an authorization
policy. Existing workspace scope and Agent-to-Knowledge-base assignments remain
authoritative. Retrieval does apply the source effective window and propagates
authority into the Context evidence boundary.

`knowledge.source_artifacts` stores the local MVP's immutable raw artifact as
`bytea`, bound to its workspace/base/source and creator. It accepts only the
four exact media types, validates a lowercase SHA-256 content hash, and caps
the stored value at 524,288 bytes. The table is a deterministic database
adapter, not a production object store. Its content is unavailable through the
product projection and must not be copied into jobs, events, logs, tickets, or
evaluation reports.

Document versions now preserve artifact, submitter, processing-pipeline,
normalizer, chunker, embedding-model/dimension, processed-content-hash,
instruction-like-count, and processing-time provenance. `DRAFT` and
`PROCESSING` rows may have no extracted content. A Phase 10 `READY` or
`ARCHIVED` row must have the complete pinned component identity and processed
content; ready, archived, and failed versions cannot be rewritten. Each chunk
has a database-checked lowercase SHA-256 of its exact stored content.

`knowledge.ingestion_runs` is the bounded durable lifecycle. The unique
`(workspace_id, source_id, artifact_content_hash, pipeline_version)` key is the
processing replay identity. Runs bind one artifact, document version, and
durable job and move through `QUEUED`, `PROCESSING`, `READY`, or `FAILED`.
They store only bounded counts, safe failure metadata, timestamps, attempts,
and the corpus generation produced by publication. `knowledge.ingestion_events`
provides append-only ordered lifecycle evidence with an 8 KiB payload ceiling;
raw and extracted content is forbidden from those payloads.

`knowledge.admit_ingestion` is the application role's narrow write capability.
Its exact-signature `SECURITY DEFINER` contract uses a fixed search path and
rechecks transaction-local tenant context, active membership with
`knowledge:write`, active Knowledge base, immutable source governance,
media/type binding, artifact bytes/hash, the exact Phase 10 pipeline, and
job/outbox limits. In one transaction it creates or replays the
source/artifact/version/run, inserts an identity-only
`knowledge.source.ingest` job on queue `knowledge-ingestion`, and appends
`knowledge.ingestion.queued` plus queued lifecycle evidence. Runtime roles do
not receive direct artifact mutation authority.

The application service wraps admission, a content-safe
`knowledge.ingestion.submitted` audit record, and HTTP idempotency completion in
the same tenant transaction. An exact API replay returns the stored response
without appending another audit/outbox/lifecycle record.

Worker lifecycle and publication execute only through the worker-only
`knowledge.begin_ingestion`, `knowledge.publish_ingestion`, and
`knowledge.fail_ingestion` capabilities. Each verifies the current job owner,
monotonic lease version, leased status, and unexpired PostgreSQL time through
the existing `infra.assert_job_lease` fence. Each is an exact-signature
`SECURITY DEFINER` function with a fixed search path, tenant-context check, and
worker-only execution grant. `begin_ingestion` is the narrow path that returns
otherwise inaccessible raw artifact bytes. Extraction and embedding happen
outside the database transaction. The publication transaction validates exact
artifact/content/component/chunk/embedding identities, writes all processed
rows, archives the previous current version, advances the current pointer and
corpus generation, and marks the ingestion ready atomically. An expired or
reclaimed worker cannot commit. Exact ready replay returns the existing state;
changed output is an integrity conflict.

First publication appends the `knowledge.version.activated` outbox event in the
same transaction. Exact ready replay returns without another outbox/lifecycle
record. Both Phase 10 outbox event types use the existing local-capture handler
in the MVP.

`fail_ingestion` returns retryable processing work to `QUEUED` or atomically
terminalizes the run/version as `FAILED`. A trigger using
`knowledge.terminalize_ingestion_on_job_dead_letter` reconciles generic job
dead-letter transitions even when no handler runs, so a dead job cannot strand
its ingestion in `QUEUED` or `PROCESSING`.

Phase 10 retrieval joins only `sources.current_document_version_id`, not
`max(version)` or the newest `READY` row. Existing seeded ready sources are
backfilled with their current version without inventing a new artifact.
Admitting or failing a higher version therefore leaves the previous complete
current version retrievable.

Drain all schema-34 API and worker processes before applying migration 0035.
The Phase 10 API, worker, and retrieval repositories require schema 35 exactly.
The app and worker may read tenant-scoped ingestion-run projections but have no
direct artifact-content or ingestion-event table access. Event writes and
dead-letter reconciliation stay inside the reviewed definer functions and
trigger. Phase 10 revokes the worker's legacy direct source/version/chunk
mutation privileges; it can publish only through the fenced function. After
migration, run `pnpm db:audit`; verify every new tenant table has
workspace-leading composite identity, workspace-qualified foreign keys,
enabled and forced RLS, exactly one owner and one tenant policy, PUBLIC denial,
the expected direct ACLs, immutable triggers, and only reviewed definer
function execution. Applied migration 0035 must never be edited for rollback.

## Phase 11 schema reuse and model configuration publication

Phase 11 adds no table, function, policy, role, grant, constraint, or index. The
existing immutable `agent.agent_config_versions` and the Agent's
`current_config_version_id` pointer carry provider/model selection; Phase 8 AgentRun snapshots and
`agent_runtime.model_invocations` carry admitted identity and physical-attempt
evidence. API and worker schema compatibility therefore remains exactly 35.

The deterministic seed deliberately leaves configuration version 7 active with
`fake/scripted-phase1`. Enabling or disabling live execution never edits that
seed or a published configuration in place. A non-production operator may
publish a new immutable version through:

```bash
NODE_ENV=development \
ALLOW_AGENT_MODEL_CONFIG_MUTATION=true \
pnpm agent:model:publish -- \
  --workspace-id <uuid> \
  --agent-id <uuid> \
  --actor-id <uuid> \
  --expected-current-version <n>
```

The command reads the selected `LLM_PROVIDER` and `LLM_MODEL`, uses the isolated
migration/operator database connection, verifies the actor and current
configuration, and advances the pointer only on the exact expected-version
match. Restore fake by publishing another immutable version:

```bash
NODE_ENV=development \
ALLOW_AGENT_MODEL_CONFIG_MUTATION=true \
pnpm agent:model:restore-fake -- \
  --workspace-id <uuid> \
  --agent-id <uuid> \
  --actor-id <uuid> \
  --expected-current-version <n>
```

An expected-version mismatch is a concurrency conflict to inspect, not a reason
to update the pointer manually. The commands are refused in production and
without explicit authorization. They must not run with application or worker
credentials and never rewrite seed data.

At normal message admission, the API compares the active published
`model_provider`/`model_name` with deployment configuration before inserting a
message, AgentRun, or job. The worker separately re-attests the immutable
AgentRun snapshot. This prevents a partial API/worker/configuration rollout from
creating new unexecutable work, while preserving the historical identity of
already admitted runs.

## Phase 12 guarded SMS identity and delivery evidence

Migration `0036_twilio_sms_channel.sql` advances exact compatibility from
schema 35 to schema 36. It adds the minimum durable boundary for one text-only
Twilio SMS channel:

- `conversation.channel_bindings` owns the Twilio Account SID/destination
  business-number route, its active/disabled state, assigned Agent, service
  principal, and the restricted API key SID as `credential_reference`. That SID
  may be a secret-manager lookup key; the table never stores an Auth Token or
  API key secret. The provider/account/business-number route is globally unique,
  so one inbound destination cannot resolve to two workspaces.
- `conversation.contact_channel_addresses` binds one pre-provisioned E.164
  address to a tenant contact and binding, with active/blocked and
  unknown/opted-in/opted-out state plus bounded consent evidence. Phase 12 does
  not create a CRM contact from an unknown provider address.
- SMS conversations carry workspace-qualified binding and contact-address
  references and a bounded thread key. Messages carry the current delivery
  projection and, after acceptance or an authenticated status receipt, the
  provider message identifier. Existing local conversations remain valid with
  no channel binding.
- `conversation.provider_events` is the durable webhook idempotency receipt. It
  stores normalized provider identities, processing state, a SHA-256 payload
  fingerprint, and an optional message link, never the raw form body. Its
  provider/account/event key is globally unique to stop cross-workspace replay.
- `conversation.delivery_attempts` records each bounded send attempt, stable
  logical idempotency identity, provider acceptance identity, response
  fingerprint, retry classification, and terminal evidence.
  `conversation.delivery_events` is an append-only, ordered state-transition
  history and links a signed status receipt when one caused the transition.

The API-only `conversation.resolve_twilio_sms_binding(account_sid,
business_address)` definer is the narrow pre-tenant routing capability. It may
locate an active or disabled binding, but only under an active workspace,
service principal/membership, Agent, and published Agent configuration. This
allows a historical signed delivery receipt to find its existing attempt after
the binding is disabled. A valid Twilio signature is still required before the
API calls it. After resolution, new inbound admission uses an ordinary tenant
transaction, requires the binding to be `ACTIVE`, and requires the source
address to match the existing server-owned contact-address record; historical
callbacks remain reconcilable after that address is blocked. The provider body
cannot name a workspace or principal. The product `/messages` transaction
accepts only a `LOCAL` conversation, so a tenant Bearer token cannot bypass
this boundary to append an SMS Message or AgentRun.

An admitted inbound text commits the normalized provider receipt,
deterministic SMS conversation, inbound Message, ownership outcome, optional
AgentRun/job, audit, and event evidence in one tenant transaction. Identical
provider replay is idempotent; conflicting replay fails closed. Outbound Agent
finalization commits the outbound Message, initial delivery attempt/event, and
an identity-only `conversation.sms.deliver` job in the
`channel-delivery.twilio-sms.<partition-hash>` queue family. The hash binds the
non-secret Account SID, API-key SID, and service principal so a worker cannot
claim another credential installation's delivery. This is a dedicated
reliability job, not an outbox publication.

The worker must recheck its lease; require its `SERVICE`/`API_KEY` actor to equal
the binding service principal; match deployment Account/API-key SIDs to the
binding references; and recheck current ownership, automation, conversation,
binding, address, consent, and opt-out state before changing an attempt to
`SENDING`. Its provider deadline must leave at least 1000 ms inside both the job
lease and fixed 30-second delivery-job timeout for the fenced result write.
Only an authoritative HTTP 429 can create a bounded retry attempt; another
explicit 4xx fails permanently. HTTP 408, every 5xx, timeout, crash after
possible dispatch, or untrustworthy success response moves the attempt and
Message to `RECONCILIATION_REQUIRED`; automatic replay is forbidden. Provider
acceptance is only `SENT`. Signed, deduplicated status callbacks use the
attempt-specific path ID only as a locator and must also pass account, binding,
address, and provider-identity checks. Callback `To` may be absent; the locked
attempt graph then supplies the expected contact address, while any supplied
value must match it exactly. A valid callback can attach the provider
Message SID after a lost send response and advance the projection monotonically,
but it cannot regress a later state. Twilio receives that callback URL only in
the request sent after durable `SENDING`; a signed callback against `PENDING`
is retained as ignored evidence without changing Message/attempt state or
attaching its SID.
A disabled binding can accept only this authenticated historical receipt path;
new inbound and the worker's pre-send fence continue to require `ACTIVE`.

All Phase 12 tenant tables use workspace-leading composite identities,
workspace-qualified foreign keys, enabled and forced RLS, owner/application/
worker ACLs, PUBLIC denial, and migration-audited policies. Provider-event
identity and delivery-event history are mutation-protected. Column grants let
the API update only callback-owned delivery fields; it cannot rewrite the
worker-owned provider request ID, response fingerprint, or trigger-owned
timestamp. The worker retains the request-ID and response-fingerprint fields;
neither runtime role can target `updated_at` directly. Direct operational table
repair is not supported; leave ambiguous sends in reconciliation until a
reviewed resolution capability exists.

Drain every schema-35 API and worker before applying migration 0036, run
`pnpm db:audit`, and start only schema-36 artifacts after the release gates
pass. To roll back runtime behavior, stop split processes, restore
`CHANNEL_PROVIDER=disabled`, and leave the schema and evidence intact. Never
edit or reverse an applied migration, delete provider receipts, or rewrite
delivery state to make a retry eligible. See the
[Phase 12 SMS runbook](../docs/runbooks/phase12-twilio-sms-delivery.md) and
[Phase 12 threat model](../docs/security/phase-12-threat-model.md).

## Tenant transactions

Every tenant operation must begin an explicit transaction and set context on
that same connection before querying tenant state:

```sql
BEGIN;
SELECT platform.set_tenant_context(
  '00000000-0000-7000-8000-000000000001'::uuid,
  '00000000-0000-7000-8000-000000000101'::uuid
);
-- tenant queries here
COMMIT;
```

`set_tenant_context` calls `set_config(..., true)`, so both GUC values are
transaction-local and cannot leak through the connection pool. Authentication
middleware must treat signed workspace/principal identifiers as candidates,
set them, and then validate the active `iam.workspace_memberships` row before
performing any other tenant work.

Worker claims are intentionally cross-tenant. A worker calls
`infra.claim_jobs` or `infra.claim_outbox_events`, receives rows carrying their
`workspace_id`, commits the short claim transaction, and processes each row in
a new transaction whose tenant context matches that `workspace_id`. Completion
and retry transitions use the worker-only `complete_*` and `fail_*` functions;
each checks `lease_owner` plus the monotonically increasing `lease_version` so
a stale worker cannot commit after a row has been reclaimed.

Phase 1–4 workers may insert new `infra.jobs` for deterministic post-turn state
processing and `infra.outbox_events` for committed domain events. They cannot
read or update those reliability tables directly; all claim, completion,
failure, retry, and dead-letter transitions remain behind fenced worker
functions. Migration 0030 marks policy-enabled terminal AgentRuns without an
output as state `SKIPPED`, and projects an exhausted policy-1 `post-turn` job as
state `FAILED` without changing the already-terminal response.

Phase 10 admission inserts its `knowledge.source.ingest` job and queued event
through `knowledge.admit_ingestion`. The worker loads the immutable artifact and
mutates ingestion state only through lease-fenced Knowledge capabilities; it
does not gain an application admission path or an unfenced current-pointer
write. Artifact bytes remain in `knowledge.source_artifacts`, never the job
payload.

Phase 12 signed ingress resolves only the server-owned route before tenant
context exists, then opens a normal application transaction using the resolved
workspace/service principal. New inbound validates an active binding and
pre-provisioned contact address; a status callback may use a disabled binding
only to reconcile an existing attempt. Its dedicated credential/principal-
partitioned `channel-delivery.twilio-sms.*` job contains only the Message UUID;
the worker reloads content and current policy under tenant context after a
lease-fenced claim. Provider forms, message
content, and credentials must never be copied into a job or outbox payload.

Administrative one-shot processing can use `infra.claim_job_by_id` and
`infra.claim_outbox_event_by_id`. These preserve the same eligibility,
dead-letter, lease, privilege, and fencing rules while locking and mutating only
the supplied `(workspace_id, job_id/event_id)` pair.

Outbox rows carry the complete event envelope: event and aggregate versions,
business occurrence time, UUID trace ID, correlation/causation, and an object
payload. The worker routes the `(event_type, event_version)` pair to one
registered handler and dead-letters unsupported or malformed work.

Phase 4 rollback changes the active immutable agent configuration from version
6 to version 5; it does not reverse migrations 0030/0031 or delete tasks,
candidates, decisions, traces, or Memory lineage. Never edit an applied
migration to disable a policy or registry version.
