# ADR 0018: Controlled Twilio SMS channel and delivery reconciliation

- Status: Accepted
- Date: 2026-09-04
- Owners: Conversation Runtime, Platform, Security, Reliability
- Extends: ADR 0002, ADR 0003, ADR 0006, ADR 0012, ADR 0017

## Context

The canonical
[Durbash Conversation Runtime Architecture](../Durbash_Conversation_Runtime_Architecture_v0.1.docx)
requires channels to transport messages while the Conversation Runtime owns
conversation identity, ordering, ownership, and durable state. It requires an
inbound message to be persisted before reasoning, separates message state from
transport attempts, and places one real SMS or WhatsApp adapter with delivery
tracking after the local/test adapter (pages 1–12 and 19–20). The exact channel
provider, media stack, automatic unknown-contact policy, reopen timeout, and
multi-channel hardening are explicitly deferred (pages 20–21).

Phases 1–11 use a `LOCAL` conversation channel and local outbox capture. Those
paths prove tenant scope, causal AgentRun admission, ownership fencing, and
at-least-once reliability, but they do not prove an authenticated provider
webhook, destination-to-workspace routing, outbound transport, delivery
receipts, or ambiguous-send handling. Treating an accepted HTTP request as
customer delivery, or retrying after an uncertain network outcome, would create
false state or duplicate customer messages.

Phase 12 selects one narrow first channel: text-only Twilio SMS. It remains a
guarded local-MVP capability. The default composition makes no Twilio request,
production boot remains disabled, and the HTTP server remains loopback-only.

## Decision

### Add one closed channel adapter without changing the default

`CHANNEL_PROVIDER=disabled` is the default. Twilio SMS is available only when
all of the following are true:

- `CHANNEL_PROVIDER=twilio_sms`;
- `ALLOW_LIVE_CHANNEL=true`;
- `TWILIO_DATA_EGRESS_ACKNOWLEDGED=true`;
- the Account SID is exactly `AC` plus 32 hexadecimal characters;
- the webhook base URL is canonical HTTPS without credentials, query, or
  fragment;
- the provider timeout leaves at least 1000 ms inside both `JOB_LEASE_MS` and
  the fixed 30-second channel-delivery job timeout;
- `TWILIO_MAX_OUTBOUND_ATTEMPTS` does not exceed `JOB_MAX_ATTEMPTS`;
- the required mode-specific credential is present; and
- the API and worker run as separate processes.

`KERNEL_PROCESS_MODE=all` is rejected for Twilio. The existing unconditional
production and non-loopback guards are unchanged. Phase 12 therefore does not
authorize a public tunnel, reverse proxy, or production webhook deployment.

The adapter accepts only SMS text. E.164 addresses and bounded Twilio account,
message, request, status, and error identifiers are validated through closed
contracts. Media, attachments, MMS, WhatsApp, email, edits, deletes, and
provider-specific conversation ownership remain outside this slice.

### Partition provider credentials by process

The API process receives `TWILIO_WEBHOOK_AUTH_TOKEN` only for Twilio signature
verification. It scrubs and does not retain the outbound API key SID or secret.
The worker process receives only `TWILIO_API_KEY_SID`,
`TWILIO_API_KEY_SECRET`, and `TWILIO_SERVICE_PRINCIPAL_ID`; the SID must be
exactly `SK` plus 32 hexadecimal characters and the principal must be a UUID.
The principal ID is not a secret, but it is a worker-only authority selector
and must equal the binding's service principal. The worker scrubs and does not
retain the webhook Auth Token. The API scrubs the API key pair and service
principal ID.

Disabled-channel startup removes the Account SID, every Twilio credential, and
the service-principal authority selector. The conventional ambient aliases
`TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY`, and `TWILIO_API_SECRET` are forbidden and
scrubbed in every runtime mode. This prevents an SDK or future helper from
silently acquiring a broader credential. Secrets and raw provider payloads are
never stored in PostgreSQL.

The API key SID is the binding's `credential_reference`; it is an identifier
that may be used as a secret-manager lookup key, never the API key secret. The
Account SID is credential metadata and is handled as sensitive configuration
even though it cannot authenticate alone.

### Authenticate provider ingress before deriving tenant authority

The channel boundary registers only these form endpoints:

- `POST /webhooks/v1/twilio/sms/inbound`;
- `POST /webhooks/v1/twilio/sms/status/{deliveryAttemptId}`.

They accept a bounded `application/x-www-form-urlencoded` body and no query
parameters. They are not authenticated with a product Bearer token. Instead,
the API validates the bounded `X-Twilio-Signature` against the exact configured
canonical URL and complete form before normalized provider data reaches the
persistence boundary. The status signature covers its validated
`deliveryAttemptId` path segment as well. Forwarded host or protocol headers
cannot change the signed URL. The form's Account SID must also equal the
configured Account SID.

The product `POST /api/v1/conversations/{conversationId}/messages` admission
path remains for `LOCAL` conversations only. It rejects an SMS conversation
before Message or AgentRun creation, even for an otherwise authorized tenant
principal. Signed provider ingress is the only Phase 12 SMS admission path.

The provider payload never selects a workspace. After authentication, the
narrow resolver locates exactly one server-owned route by
`(TWILIO, AccountSid, destination E.164)`. It may locate an `ACTIVE` or
`DISABLED` binding so a historical signed status receipt is not orphaned when
sending is disabled. The route must still point to an active workspace,
service principal and membership, Agent, and published Agent configuration.
Inbound admission then revalidates that the binding is `ACTIVE`, and the source
E.164 address must already exist as an active `contact_channel_addresses` row
under it. There is no just-in-time workspace, contact, or channel-address
creation and no fuzzy phone matching.

The resolver is only a pre-transaction locator. Before relying on its result,
the tenant transaction calls an API-only definer fence that locks and
revalidates the exact active/nondeleted workspace, active service principal,
active `SERVICE` membership, active Agent and current `PUBLISHED`
configuration, and exact active binding. It then calls a second API-only fence
that locks the binding plus the active contact/address row. Permissions,
configuration, address status, and consent are selected again after those
locks and remain stable through receipt, Message, and optional AgentRun/job
commit. A known inbound Message may still be retained after consent withdrawal
or loss of `job:execute`, but either condition prevents autonomous execution.
Delivery callbacks deliberately bypass the active-binding admission fence so a
signed historical receipt can still reconcile a disabled binding.

An SMS conversation is bound to the workspace, binding, contact address,
contact, Agent, and deterministic channel thread key. A phone number in another
workspace or binding is a different identity even when its visible digits are
the same.

### Persist inbound state atomically before reasoning

Each normalized provider event has a stable provider event key and SHA-256
payload fingerprint. `conversation.provider_events` supplies the durable
receipt. An exact retry replays the original result; reuse of the same provider
identity with a changed fingerprint is an integrity conflict.

For an admissible inbound text, one tenant transaction:

1. retains the normalized provider receipt without the raw form;
2. resolves or reuses the deterministic SMS conversation;
3. persists exactly one inbound `Message` with the Twilio Message SID as its
   channel identity;
4. applies current ownership and automation policy;
5. creates at most one causally linked AgentRun and identity-only
   `agent-turns` job; and
6. records the corresponding audit and domain-event evidence.

The message is durable before any Agent Runtime reasoning. Exact webhook
re-delivery cannot create another message, AgentRun, or job. A current
human-owned, assist/off, inactive, blocked, or otherwise ineligible conversation
does not acquire autonomous execution merely because the provider delivered a
message.

### Separate logical output from provider delivery

Agent finalization keeps the existing ownership, automation, conversation
version, AgentRun lease, and job lease fences. For an SMS conversation it
atomically persists:

- the outbound logical `Message` with delivery state `PENDING`;
- one `delivery_attempts` record and append-only `ATTEMPT_CREATED` event;
- one identity-only `conversation.sms.deliver` job on the dedicated
  `channel-delivery.twilio-sms.<partition-hash>` queue family; and
- the existing AgentRun, audit, post-turn, and domain-event state.

The delivery job is deliberately not an outbox publication. Outbox rows remain
domain integration events and their local capture remains distinct from an SMS
send. The delivery job payload contains only `messageId`; it never contains the
message body, addresses, provider credential, or raw provider data.

The queue partition hash is SHA-256 over the server-owned Account SID, API key
SID reference, and normalized service principal ID. These identifiers therefore
do not appear in the queue name. Finalization derives the queue from the
binding, and a worker registers only the exact queue derived from its deployment
authority. A worker for another account, key, or principal cannot claim the
job. The conversation ID remains the job partition key within that authority
queue.

Immediately before transport, a worker-only database send fence locks the
Message, Conversation, workspace, service principal, membership, Agent, active
configuration, binding, and contact address in one transaction. It revalidates
an active, nondeleted workspace; active `SERVICE` principal; active `SERVICE`
membership containing `job:execute`; active Agent with a `PUBLISHED` active
configuration; active binding and address; `OPTED_IN` consent; and binding
principal equality. The handler also requires a `SERVICE`/`API_KEY` actor,
matching deployment Account/API-key SIDs, a current job lease, and sendable
conversation ownership, automation, and status. Any authority or policy
mismatch records a structured suppression rather than sending.

If actor resolution fails because the configured SMS service principal,
workspace membership, or `job:execute` permission was revoked after the job was
claimed, the Phase 0 worker uses a tightly scoped channel-terminalization actor
to reach that same database fence. This fallback grants no transport authority:
only the guarded SMS queue can use it, the database revalidation fails closed,
and the handler durably records `CHANNEL_AUTHORITY_SUPPRESSED` and completes the
job instead of cycling it to `DEAD_LETTER`. Other actor-resolution failures
retain the normal worker failure path.

The fenced transaction changes the Message and attempt to `SENDING`, appends
`SEND_STARTED`, reasserts the job lease, and commits before any network I/O.
That durable `SENDING` commit is the irreversible provider-dispatch point.
Authority changes serialized before it suppress the send; changes committed
after it cannot recall a request that may now be in flight. A reclaimed
`SENDING` attempt is held for reconciliation and is never blindly resent.

A synchronous 2xx response counts as acceptance only with a valid provider
Message SID and one of `accepted`, `scheduled`, `queued`, `sending`, or `sent`.
Every such response advances the logical Message and attempt only to `SENT`.
`DELIVERED`, `READ`, and terminal provider states require a signed status
callback; an unexpected terminal state in the create response is held as
`RECONCILIATION_REQUIRED`. The stable logical identity is workspace +
conversation + AgentRun + outbound message, and every physical attempt has an
explicit one-based attempt number.

### Retry only when nonacceptance is authoritative

A bounded authoritative HTTP 429 response is the only automatic-retry
classification and remains subject to the configured attempt ceiling. Other
explicit 4xx nonacceptance responses terminate as `FAILED`. HTTP 408 and every
5xx response are ambiguous because acceptance may have occurred; an
unclassified HTTP or provider outcome is likewise not proof that dispatch did
not occur.

A timeout, connection failure, worker interruption after dispatch, oversized
response, malformed successful response, or any other outcome that could hide
provider acceptance becomes `RECONCILIATION_REQUIRED`. Automatic retry stops;
the system must not generate a new identity or guess that no SMS was sent. The
original attempt, job, logical key, safe error code, and timestamps remain
available for investigation. Phase 12 does not add a manual resolution UI or a
provider status-query reconciler.

`infra.jobs.attempt_count` counts infrastructure claims/handler executions. A
delivery attempt's `attempt_number` counts physical provider requests.
Reclaiming a job that still owns a `PENDING` attempt must continue that same
physical attempt regardless of the infrastructure count. Only an authoritative
retryable provider result creates the next physical attempt number. Startup
requires `TWILIO_MAX_OUTBOUND_ATTEMPTS <= JOB_MAX_ATTEMPTS`, but the two counters
must never be substituted for each other.

### Apply signed delivery receipts monotonically

The status endpoint authenticates and deduplicates callbacks through the same
provider boundary. Twilio receives an attempt-specific callback URL when the
send is constructed. Its `deliveryAttemptId` path segment is only a locator,
not authorization: the signature must cover the exact URL, the Account SID and
server-owned binding/business address must match, and the locked attempt graph
must resolve its existing contact address even if subsequently blocked. Twilio
does not guarantee that every status callback includes `To`; when it is absent,
the callback cannot choose an address and the locked graph supplies the expected
one. When `To` is present, it must be valid E.164 and exactly match that expected
address. The provider Message SID must not already be attached to another
delivery attempt or Message in the resolved workspace. The validated locator is folded into
the normalized receipt identity and fingerprint before reservation, so a
callback on the wrong path cannot consume the correct path's replay identity.
A callback that fails those checks cannot update delivery state. A `DISABLED`
binding remains locatable for this authenticated historical receipt only;
disabled status still blocks new inbound admission and outbound send.

Twilio learns the attempt-specific `StatusCallback` URL only in the provider
request sent after `SENDING` and `SEND_STARTED` commit. A callback received
while the attempt is still `PENDING` is therefore not causal evidence of that
send, even when its signature is valid. The normalized receipt and linked
ignored evidence may be retained, but the attempt and Message remain `PENDING`
and the callback cannot attach its provider SID.

This locator allows a valid signed callback to attach the provider Message SID
when the original send response was lost and the attempt is already
`RECONCILIATION_REQUIRED`. Normalized receipt evidence is stored before the
closed provider status is applied:

- accepted, scheduled, queued, sending, and sent → `SENT`;
- delivered → `DELIVERED`;
- read → `READ`;
- undelivered and failed → `FAILED`; and
- canceled → `CANCELLED`.

Duplicate and stale callbacks are retained or ignored idempotently and cannot
regress a later state. A signed authoritative callback may resolve a
`RECONCILIATION_REQUIRED` attempt unless it is held for a provider-identity
conflict. `delivery_events` remains append-only and records whether the
transition was applied or ignored without retaining the raw callback.

A signed callback and the synchronous create response may commit in either
order. When both carry the same provider Message SID, the authoritative
monotonic state is retained and the worker does not overwrite it or fail the
job. When they disagree, whichever SID arrived first remains the canonical
`provider_message_id`; the later contradictory signed-callback or accepted
response SID is retained separately. Both race orders hold the attempt and
Message in `RECONCILIATION_REQUIRED` with bounded request/fingerprint evidence
and a safe conflict code, and later callbacks cannot automatically clear the
identity conflict. A callback-originated conflict also emits linked normalized
delivery, audit, and outbox evidence without retaining its raw payload.
Conversely, an ignored callback against a never-sent `PENDING` attempt or an
already terminal never-sent attempt does not attach its provider SID to the
attempt or Message.

### Keep retained evidence content-safe

Provider receipts retain normalized identifiers, event kind, a payload
fingerprint, processing state, and safe failure code. Delivery attempts/events
retain bounded status, attempt, provider and conflicting-provider identifiers,
safe provider-request/error identifiers, response fingerprints, and timestamps.
Customer message text remains only in the normal tenant-scoped `messages`
record; it is excluded from job and outbox payloads, delivery evidence, audit
metadata, metrics, and logs. Authorization headers, webhook tokens, API secrets,
raw forms, raw responses, and unsafe provider error messages are excluded from
durable evidence and observability; mode-specific credentials exist only in
their authorized process memory, and the API retains a raw form only long enough
to authenticate and normalize it.

### Advance exact schema compatibility

Migration `0036_twilio_sms_channel.sql` advances exact compatibility to schema 36. It adds server-owned channel bindings, pre-provisioned contact addresses,
provider receipts, delivery attempts, and append-only delivery events; extends
conversations and messages with SMS identity/delivery state; and installs
workspace-leading keys, tenant-qualified foreign keys, forced RLS, exact
runtime grants, immutable evidence triggers, the narrow binding resolver, and
API-only inbound/worker-only outbound locking fences.

All schema-35 API and worker processes must be drained before applying the
migration. Migration 0036 is immutable after application. Rollback disables
the channel and drains delivery work; it does not reverse the migration or
delete receipt/delivery evidence.

## Alternatives considered

### Implement WhatsApp first

Rejected for this phase. The canonical architecture permits either SMS or
WhatsApp, but WhatsApp adds onboarding, number strategy, session-window, and
template-policy decisions that remain deferred. Choosing SMS here does not
preselect a future multi-channel abstraction.

### Use Twilio's Account Auth Token for outbound sends

Rejected. The API needs the Auth Token to verify Twilio's webhook signature;
giving that broader credential to the worker would collapse ingress and egress
authority. Outbound transport uses a separately restricted API key.

### Put SMS sends in the domain outbox

Rejected. A domain event and a provider send have different state,
idempotency, retry, and reconciliation semantics. A dedicated delivery job can
hold uncertain transport without falsely completing or repeatedly publishing
an outbox event.

### Retry every timeout or worker crash

Rejected. Twilio may have accepted a request even when Durbash did not receive
or persist the response. A blind retry can create a duplicate customer SMS.

### Create unknown contacts from webhook input

Rejected for Phase 12. Provenance, merge, collision, consent, and abuse policy
must be decided before provider-controlled identity can create CRM state.

## Consequences

The kernel now has one provider-specific, text-only conversation transport
whose inbound admission, outbound attempt, and delivery receipt state remain
owned by the Conversation Runtime. Duplicate provider delivery is idempotent,
tenant routing is server-owned, ownership/consent changes suppress sends, and
ambiguous dispatch is visible without automatic duplication.

Operators must pre-provision bindings and contact addresses, protect two
separate credential classes, keep API and worker processes isolated, verify
the exact Twilio callback configuration, monitor the delivery queue family by
its `channel-delivery.twilio-sms.` prefix, and manually investigate unresolved
ambiguous attempts. This phase does not provide public deployment, managed
ingress, production secret management, automatic reconciliation, media,
unknown-contact onboarding, campaigns, multi-provider failover, or
multi-channel hardening.
