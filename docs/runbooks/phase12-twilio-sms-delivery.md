# Phase 12 guarded Twilio SMS delivery runbook

## Purpose and boundary

Phase 12 implements one text-only Twilio SMS adapter with authenticated inbound
forms, server-owned tenant routing, durable delivery attempts, and signed
monotonic delivery callbacks. It follows
[ADR 0018](../adrs/0018-controlled-twilio-sms-channel.md), the
[Phase 12 threat model](../security/phase-12-threat-model.md), and the
first-real-channel milestone in the canonical
[Durbash Conversation Runtime Architecture](../Durbash_Conversation_Runtime_Architecture_v0.1.docx)
(pages 6–12 and 19–21).

The safe default is still `CHANNEL_PROVIDER=disabled`. Phase 12 does not enable
production, a non-loopback bind, or a public tunnel/proxy. A normal combined
`pnpm dev` process cannot run the Twilio channel. Real provider activation is a
reviewed local/non-production exercise using isolated API and worker processes;
it is not deployment evidence.

Only pre-provisioned active bindings and contact SMS addresses admit new
inbound or outbound work. A disabled binding may still locate authenticated
historical delivery receipts for an existing attempt; it cannot admit a new
message or send. The runtime does not create unknown contacts, merge phone
identities, ingest media, or originate campaigns.

## Durable objects and states

Migration `0036_twilio_sms_channel.sql` advances exact schema compatibility to
36 and adds:

| Object                                   | Purpose                                                                                                                                                                          |
| ---------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `conversation.channel_bindings`          | Maps one Twilio Account SID and business E.164 destination to an active workspace, Agent, service principal, and restricted API key SID reference. It stores no provider secret. |
| `conversation.contact_channel_addresses` | Maps one pre-provisioned contact E.164 address to a binding with active/blocked and consent/opt-out state.                                                                       |
| `conversation.provider_events`           | Deduplicates normalized inbound/status events by provider identity and payload fingerprint; raw forms are forbidden.                                                             |
| `conversation.delivery_attempts`         | Tracks physical sends, logical idempotency, accepted/conflicting provider identities, safe error evidence, and reconciliation state separately from the message.                 |
| `conversation.delivery_events`           | Append-only ordered evidence for every delivery-state decision, including ignored callbacks.                                                                                     |

`conversation.conversations` supports `SMS` plus binding/contact-address/thread
identity. `conversation.messages` retains nullable delivery status and provider
Message SID. Local conversations keep null channel/delivery fields and retain
their existing behavior.

The closed delivery lifecycle is:

```text
PENDING → SENDING → SENT → DELIVERED → READ
                 ↘ FAILED
                 ↘ SUPPRESSED
                 ↘ CANCELLED
                 ↘ RECONCILIATION_REQUIRED
```

Provider acceptance advances only to `SENT`. Duplicate or older callbacks do
not regress state. A signed authoritative callback may resolve
`RECONCILIATION_REQUIRED` unless it is held for a provider-identity conflict.

## Configuration contract

The API and worker must receive the same non-secret channel values:

| Setting                           | Required value or meaning                                                                                  |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `NODE_ENV`                        | `development` or `test`; `production` remains rejected                                                     |
| `HOST`                            | `127.0.0.1`, `localhost`, or `::1` only                                                                    |
| `PHASE1_ENABLED`                  | exactly `true`; the channel depends on the product conversation and AgentRun slice                         |
| `CHANNEL_PROVIDER`                | `twilio_sms`                                                                                               |
| `ALLOW_LIVE_CHANNEL`              | exactly `true`                                                                                             |
| `TWILIO_DATA_EGRESS_ACKNOWLEDGED` | exactly `true` after customer-data/provider review                                                         |
| `TWILIO_ACCOUNT_SID`              | exact configured account, `AC` plus 32 hex characters                                                      |
| `TWILIO_WEBHOOK_BASE_URL`         | canonical HTTPS origin/base path, normalized without trailing slash and without credentials/query/fragment |

Bounded transport settings are:

| Setting                        | Default |   Allowed range |
| ------------------------------ | ------: | --------------: |
| `TWILIO_INVOCATION_TIMEOUT_MS` |  `5000` |   `100`–`30000` |
| `TWILIO_MAX_RESPONSE_BYTES`    | `65536` | `1024`–`262144` |
| `TWILIO_MAX_OUTBOUND_ATTEMPTS` |     `3` |        `1`–`10` |

Startup also requires:

```text
TWILIO_INVOCATION_TIMEOUT_MS + 1000
  <= min(JOB_LEASE_MS, 30000)

TWILIO_MAX_OUTBOUND_ATTEMPTS <= JOB_MAX_ATTEMPTS
```

The fixed `conversation.sms.deliver` job timeout is 30 seconds. The required
1000 ms remainder gives the worker time to reacquire its tenant transaction,
reassert the lease, and durably record the provider result before either the
claim lease or job deadline expires. Increasing only the provider timeout is
not safe; lengthen `JOB_LEASE_MS` when appropriate, while the fixed 30-second
job timeout still caps the usable provider deadline at 29 seconds.

Credential partitioning is mandatory:

| Process | Receives                                                                                  | Must not receive/retain                                                      |
| ------- | ----------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| API     | `TWILIO_WEBHOOK_AUTH_TOKEN`                                                               | `TWILIO_API_KEY_SID`, `TWILIO_API_KEY_SECRET`, `TWILIO_SERVICE_PRINCIPAL_ID` |
| Worker  | restricted `TWILIO_API_KEY_SID`/`TWILIO_API_KEY_SECRET` and `TWILIO_SERVICE_PRINCIPAL_ID` | `TWILIO_WEBHOOK_AUTH_TOKEN`                                                  |

`TWILIO_API_KEY_SID` is exactly `SK` plus 32 hex characters. Auth Token and API
key secret are bounded non-whitespace opaque values.
`TWILIO_SERVICE_PRINCIPAL_ID` is a UUID and must equal the binding service
principal. It is not a provider secret, but it is a worker-only authority
selector: API startup scrubs it. Do not use `TWILIO_AUTH_TOKEN`,
`TWILIO_API_KEY`, or `TWILIO_API_SECRET`; startup scrubs those ambient aliases
in every mode. Disabled-channel startup also removes the Account SID and all
accepted Twilio credentials and authority selectors.

Never store live Twilio secrets in `.env`, shell arguments/history, source,
fixtures, CI for deterministic gates, logs, reports, issues, or chat. Inject
each secret through the process-specific secret mechanism. See
[development secret handling](../security/development-secrets.md).

## Preflight

1. Start from a reviewed local checkout and install exact dependencies.

2. Stop every schema-35 API and worker. Apply and audit migration 0036:

   ```bash
   pnpm db:up
   pnpm db:migrate
   pnpm db:seed
   pnpm db:audit
   ```

   Readiness and the schema-version check must report exactly 36 before a
   Phase-12-capable process handles work. Never edit migration 0036 after it has
   been applied.

3. Review the Twilio account and number outside Durbash:

   - use a dedicated non-production account/subaccount and synthetic recipient;
   - limit spend and geographic permissions at the provider;
   - issue a restricted API key for outbound Messages API use;
   - record the data-egress approval and intended retention posture;
   - confirm the exact Account SID, business E.164 number, and callback base;
     and
   - verify the configured provider timeout retains the required 1000 ms
     persistence margin inside both the job lease and fixed job timeout.

4. Confirm a reviewed administrative provisioning path has created exactly one
   active `channel_bindings` row for the Account SID/business number and an
   active service principal/membership, Agent, and published Agent
   configuration. `credential_reference` must equal the restricted API key SID;
   it may be used as a secret-manager lookup key but never contains the secret.
   The worker's `TWILIO_SERVICE_PRINCIPAL_ID` must equal this binding service
   principal.

5. Confirm the test sender already maps to the intended contact through one
   active `contact_channel_addresses` row under that binding. For outbound
   testing it must have explicit `OPTED_IN` evidence and no opt-out timestamp.
   Do not create a contact from a webhook and do not treat an inbound message as
   consent for unrelated proactive messaging.

   The checked-in seed includes reserved, non-live two-workspace bindings and
   opted-in address fixtures solely for deterministic tests. Their AC/SK values
   and telephone numbers are not credentials or routable production data.

6. Configure the exact inbound callback at Twilio:

   ```text
   <TWILIO_WEBHOOK_BASE_URL>/webhooks/v1/twilio/sms/inbound
   ```

   The worker supplies an attempt-specific `StatusCallback` on every outbound
   request:

   ```text
   <TWILIO_WEBHOOK_BASE_URL>/webhooks/v1/twilio/sms/status/<deliveryAttemptId>
   ```

   Both callbacks use `POST` form encoding. Scheme, host, port, path—including
   the exact status-callback attempt ID—and trailing-slash treatment are part of
   signature verification. Do not add query parameters or replace the dynamic
   status URL with a shared static path.

7. Confirm how the callback will be exercised. The checked-in kernel accepts
   loopback only, so an external Twilio callback cannot reach it directly. Do
   not open a tunnel, bind `0.0.0.0`, trust forwarded headers, or enable a public
   proxy under this runbook. Public ingress requires a separate ADR, threat
   model, TLS/proxy/edge-control implementation, and release evidence.

## Start isolated processes

Use two process environments with identical non-secret settings. The examples
assume the correct secret has already been injected by the process manager.

API process:

```bash
KERNEL_PROCESS_MODE=api pnpm --filter @durbash/kernel dev
```

Worker process:

```bash
KERNEL_PROCESS_MODE=worker pnpm --filter @durbash/kernel dev
```

Do not run `pnpm dev` or `KERNEL_PROCESS_MODE=all` with
`CHANNEL_PROVIDER=twilio_sms`; configuration fails closed. The API still uses
`DATABASE_URL`, and the worker uses `WORKER_DATABASE_URL`. The worker may also
hold `OPENAI_API_KEY` only when the separately guarded Phase 11 provider is
selected; Twilio activation does not weaken that provider boundary.

Check local lifecycle endpoints before injecting a synthetic webhook or
allowing outbound work:

```bash
curl --fail-with-body http://127.0.0.1:3000/health/live
curl --fail-with-body http://127.0.0.1:3000/health/ready
```

These checks prove only local process readiness. They do not prove public
reachability, callback authenticity, carrier delivery, consent, or production
safety.

## Inbound operation

The dedicated routes are outside `/api/v1` and `/internal`; do not attach a
Bearer token or tenant selector. The API accepts only bounded form data and a
bounded `X-Twilio-Signature`. It verifies the signature against the configured
canonical URL, checks the configured Account SID, then resolves the
destination binding and source contact address server-side.

Treat the global binding resolver only as a locator. Inside the tenant
transaction, an API-only binding-authority fence first locks and revalidates
the active/nondeleted workspace, active service principal and `SERVICE`
membership, active Agent/current `PUBLISHED` configuration, and exact active
binding. A second API-only fence locks that binding plus the active contact and
address. The API then re-selects permissions, configuration, address status,
and consent under the held locks before it persists the inbound decision. A
known inbound Message may persist after opt-out or loss of `job:execute`, but
neither state can create an autonomous AgentRun/job. These ACTIVE admission
fences are intentionally not used for signed historical delivery callbacks.

Do not submit SMS traffic to the product
`POST /api/v1/conversations/{conversationId}/messages` route. That admission
path accepts `LOCAL` conversations only and rejects an SMS conversation before
creating a Message or AgentRun, even when the caller has a valid product token.
Signed provider ingress is the only Phase 12 SMS admission path.

For one valid text-only inbound event, receipt, deterministic conversation,
inbound Message, ownership decision, AgentRun/job when allowed, audit, and
domain event commit atomically. The API returns empty TwiML only after durable
processing. An exact provider retry replays without creating a second Message
or AgentRun. The same provider event key with a different normalized
fingerprint is an integrity conflict.

Reject or investigate rather than broadening the parser when:

- the signature or configured Account SID does not match;
- the form has missing, duplicate, malformed, or oversized required fields;
- `NumMedia` is not zero;
- Account SID, Message SID, or E.164 shape is invalid;
- the destination has no unique active binding;
- the sender has no active pre-provisioned contact address; or
- current consent, `job:execute`, or the conversation's
  ownership/automation/status disallows autonomous processing (the inbound
  Message may persist, but no autonomous run is admitted).

Never log the raw form or SMS text while diagnosing these cases.

## Outbound operation

When an SMS AgentRun finalizes, its tenant transaction stores the logical
outbound Message as `PENDING`, creates attempt 1 and `ATTEMPT_CREATED` evidence,
and inserts one identity-only job:

| Field           | Value                                                 |
| --------------- | ----------------------------------------------------- |
| queue           | `channel-delivery.twilio-sms.<partition-hash>` family |
| job type        | `conversation.sms.deliver`                            |
| payload version | `1`                                                   |
| payload         | `{ "messageId": "<uuid>" }`                           |
| job partition   | conversation ID                                       |
| dedupe identity | `sms-delivery:<messageId>`                            |

This is a dedicated job, not an outbox delivery. The
`conversation.agent_response.generated` outbox event remains a domain event and
is still handled by local capture; its success does not mean that an SMS was
sent.

`partition-hash` is SHA-256 over the binding's server-owned Account SID, API
key SID reference, and normalized service principal ID. The identifiers are not
exposed in the queue name. Finalization selects the queue from the binding;
each worker registers only the exact queue derived from
`TWILIO_ACCOUNT_SID`, `TWILIO_API_KEY_SID`, and its worker-only
`TWILIO_SERVICE_PRINCIPAL_ID`. Another account, key, or service principal
therefore cannot claim the job. The conversation ID remains a separate job
partition within that authority queue.

Before the provider call, the handler rechecks the current job lease and invokes
the worker-only database send fence. In one transaction that fence locks the
Message, Conversation, workspace, service principal, membership, Agent, active
configuration, binding, and contact address. It returns authorized only when:

- the workspace is `ACTIVE` and not deleted;
- the principal is an active `SERVICE` principal;
- its workspace membership is active, has role `SERVICE`, and still contains
  `job:execute`;
- the Agent is active and its selected active configuration is `PUBLISHED`;
- the binding and contact address are active, consent is `OPTED_IN`, and the
  binding service principal matches; and
- the message is an outbound SMS in the fenced workspace.

The handler separately requires the `SERVICE`/`API_KEY` actor and configured
Account/API-key SIDs to match the binding, then rechecks ownership, automation,
conversation state, content, and opt-out policy. An authority/policy mismatch,
empty text, or text over 8192 UTF-8 bytes produces `SUPPRESSED` evidence and no
network request.

When normal actor resolution fails specifically because the queue's configured
service principal, membership, or `job:execute` permission was revoked, the
Phase 0 worker uses a tightly scoped SMS terminalization fallback. It exists
only to enter the guarded handler and database fence, grants no send authority,
and therefore records `CHANNEL_AUTHORITY_SUPPRESSED` and completes the already
claimed job instead of repeatedly failing it into `DEAD_LETTER`. Other actor
resolution failures do not use this fallback.

For a permitted send, that same fenced transaction updates the Message and
attempt to `SENDING`, appends `SEND_STARTED`, reasserts the job lease, and
commits. This durable `SENDING` commit is the irreversible dispatch point; only
after it does the worker call the fixed Twilio Messages endpoint. A revocation
that obtains the same locks first prevents dispatch. A revocation committed
afterward cannot recall the possibly in-flight request. Any reclaimed job that
observes `SENDING` moves the attempt to `RECONCILIATION_REQUIRED` and does not
send again. The transport uses the restricted API key, rejects redirects,
applies the configured timeout, and bounds the response.

Interpret outcomes as follows:

| Outcome                                                                                                                                  | Durable response                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Bounded 2xx with valid Message SID and status `accepted`, `scheduled`, `queued`, `sending`, or `sent`                                    | Record provider identity/status and advance only to `SENT`; wait for a signed callback for any later or terminal state.                                   |
| Bounded 2xx with `delivered`, `read`, `undelivered`, `failed`, `canceled`, or another unexpected/malformed state                         | Treat the create response as invalid/ambiguous, mark `RECONCILIATION_REQUIRED`, and require signed callback evidence rather than trusting terminal state. |
| Authoritative bounded HTTP 429                                                                                                           | Preserve logical identity, record the failed attempt, and let the dedicated job retry policy create the next attempt only within the configured ceiling.  |
| Other explicit 4xx nonacceptance                                                                                                         | Record a safe code and terminal `FAILED`; do not retry.                                                                                                   |
| HTTP 408, any 5xx, timeout, connection error, interrupted dispatch, oversized response, malformed success, or other unclassified outcome | Mark `RECONCILIATION_REQUIRED`; stop automatic retry.                                                                                                     |

Do not infer delivery from AgentRun `COMPLETED`, outbox `PUBLISHED`, job
completion, or Twilio HTTP acceptance.

The job row's `attempt_count` is an infrastructure counter: it increments for
claims/handler executions. The delivery row's one-based `attempt_number` counts
physical provider requests. A reclaimed job may have an infrastructure count
greater than one while it still advances the same `PENDING` physical attempt.
Only an authoritative retryable provider result creates
`previous attempt_number + 1`. Never derive a physical attempt number from the
job count; the startup inequality between the two configured ceilings provides
capacity, not counter equivalence.

## Delivery callbacks

The worker gives Twilio
`/webhooks/v1/twilio/sms/status/{deliveryAttemptId}` for each physical attempt.
The validated UUID in the path is a locator, not authorization. The API verifies
the signature over that exact URL and complete form, rechecks the configured
Account SID, resolves the callback's business address to the server-owned
binding, requires the attempt to belong to that workspace/binding, and locks the
server-owned contact address even if it was subsequently blocked. Twilio status
callback fields can vary, so `To` is optional: an omitted value cannot select an
address and uses the locked attempt graph; a supplied value must be valid E.164
and exactly equal the locked contact address. The API also rejects a provider
Message SID already attached to any other delivery attempt or Message in the
resolved workspace.
The normalized receipt identity/fingerprint is also bound to
the validated attempt locator before reservation. An unknown, wrong-path, or
cross-tenant locator cannot update delivery state or consume the correct path's
replay identity.

Those checks allow a signed callback to attach its provider Message SID even
when the original send response was lost, then resolve a
`RECONCILIATION_REQUIRED` attempt through the closed monotonic state machine.
The normalized callback is still deduplicated by provider event identity and
payload fingerprint. Binding status may be `ACTIVE` or `DISABLED` for this
historical callback only; inbound admission and the send-time fence still
strictly require `ACTIVE`. Supported provider statuses map as follows:

Twilio cannot know an attempt's `StatusCallback` URL until the worker sends the
provider request after the durable `SENDING`/`SEND_STARTED` commit. Treat any
callback received while that attempt remains `PENDING` as causally invalid for
the send, even if its signature verifies. The API records the normalized
receipt plus ignored delivery/audit/outbox evidence, leaves Message and attempt
state `PENDING`, and does not attach the callback SID.

| Twilio status                                        | Durbash status |
| ---------------------------------------------------- | -------------- |
| `accepted`, `scheduled`, `queued`, `sending`, `sent` | `SENT`         |
| `delivered`                                          | `DELIVERED`    |
| `read`                                               | `READ`         |
| `undelivered`, `failed`                              | `FAILED`       |
| `canceled`                                           | `CANCELLED`    |

The callback appends normalized delivery evidence and updates the message and
attempt only when the transition is allowed. Duplicate or older callbacks are
idempotently ignored and cannot regress a terminal/later state.

The signed callback and synchronous provider response may commit in either
order. If their provider Message SIDs match, the authoritative monotonic state
is preserved and the worker does not overwrite it or report a false failure.
If they contradict, whichever SID arrived first remains canonical in
`provider_message_id`; the later contradictory signed-callback or accepted
response SID is retained separately. Both race orders put the attempt and
Message in `RECONCILIATION_REQUIRED` with
`CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT`, bounded provider-request identity, and
the accepted-response fingerprint. Later callbacks remain retained/ignored but
cannot clear the hold. A callback-originated conflict also creates linked
normalized delivery, audit, and outbox evidence without retaining the raw
callback payload.

An ignored callback never performs the provider-identity update. This includes
a never-sent `PENDING` attempt and a never-sent attempt already terminal with a
null provider Message SID: a signed callback may add normalized receipt and
ignored-event evidence but cannot attach its SID to either the attempt or
Message.

## Backlog and failure triage

Start with [outbox and job operations](outbox-and-jobs.md), then distinguish the
following evidence:

| Symptom                                                    | Response                                                                                                                                                                                                                                            |
| ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONFIG_INVALID` at boot                                   | Check explicit opt-ins, process separation, exact AC/SK formats, canonical callback base, mode-specific credential, transport bounds, and the 1000 ms provider-timeout/lease margin. Do not move both credentials into one process.                 |
| `CHANNEL_WEBHOOK_AUTHENTICATION_FAILED`                    | Check exact callback URL and Auth Token without logging either secret or form. Repeated unexplained failures are an incident.                                                                                                                       |
| `CHANNEL_WEBHOOK_INVALID` or `CHANNEL_WEBHOOK_UNSUPPORTED` | Inspect only bounded safe classifications and provider-side metadata. Do not log the raw form or relax text/media limits.                                                                                                                           |
| Missing binding/contact                                    | Verify reviewed provisioning, active workspace/service membership/Agent, destination number, contact address, and tenant association. Do not auto-create or fuzzy-match.                                                                            |
| Delivery `SUPPRESSED`                                      | Inspect the safe code. For `CHANNEL_AUTHORITY_SUPPRESSED`, verify workspace, principal, membership role/status/`job:execute`, Agent/active published config, binding, and address/consent state. Suppression is enforcement, not transport failure. |
| Delivery `FAILED`                                          | Inspect the safe error code. Only an authoritative HTTP 429 may have scheduled a bounded retry; another explicit 4xx is permanent. Correct provider configuration or destination policy before new work.                                            |
| Delivery `RECONCILIATION_REQUIRED`                         | Stop replacement/retry. Preserve the original IDs/key/timestamps, inspect Twilio using authorized provider tooling, and wait for a signed status callback when possible.                                                                            |
| `CHANNEL_DELIVERY_PROVIDER_ID_CONFLICT`                    | Preserve both bounded SIDs, provider-request ID, fingerprint, callback receipts, and events. Later callbacks deliberately cannot resolve this hold; escalate without changing either identity.                                                      |
| SMS delivery job `DEAD_LETTER`                             | Treat it as unresolved work, not proof of non-delivery. Reconcile provider state and attempt evidence before any intervention.                                                                                                                      |

Phase 12 has no authorized operator endpoint or UI for manually declaring an
ambiguous attempt applied/not-applied. Do not update delivery rows, complete a
job, enqueue a replacement, or generate a new logical key directly with an
owner/migrator connection. If authoritative provider state cannot be obtained,
leave the attempt held and escalate.

Backlog queries must cover the queue family, not one obsolete literal name. Use
`queue_name LIKE 'channel-delivery.twilio-sms.%'` and group results by the full
queue name before drilling into tenant/job partitions. An exact lookup for the
legacy unpartitioned name or for the illustrative `<partition-hash>` placeholder
will return an incomplete picture. Run diagnostics only through an authorized,
tenant-aware read path and keep the queue's input identifiers out of logs and
tickets.

## Security and release checks

Run the focused deterministic checks while PostgreSQL is prepared at schema 36:

```bash
pnpm --filter @durbash/kernel exec vitest run \
  src/config/load-config.test.ts \
  src/channel/twilio-sms.test.ts \
  src/channel/twilio-webhook-service.test.ts \
  src/composition/postgres-twilio-webhook-persistence.test.ts \
  src/http/routes/channel-webhooks.test.ts \
  src/worker/twilio-sms-delivery-job-handler.test.ts
pnpm db:audit
pnpm test:unit
pnpm test:integration
pnpm test:security
```

Then run the repository gates and deterministic evaluation exactly as described
by [clean-clone setup](clean-clone.md) and the
[Phase 5 evaluation runbook](phase5-kernel-evaluation.md). These commands are
required verification steps; this runbook does not claim they ran for a
particular build.

Review evidence for:

- invalid and changed signatures failing before persistence;
- product `/messages` admission rejecting SMS conversations before Message or
  AgentRun creation;
- exact replay producing one receipt/message/AgentRun/job;
- changed payload under the same provider event identity failing closed;
- two workspaces with colliding visible contact identifiers remaining isolated;
- media and unknown contacts remaining rejected;
- the API-only binding/contact fences blocking concurrent authority and consent
  mutation through the inbound transaction, re-reading post-lock policy, and
  requiring current `job:execute` plus `OPTED_IN` for autonomous execution;
- mismatched worker actor/binding service principal, Account SID, or API-key SID
  reference suppressing a send, and a differently authorized worker being
  unable to claim the partitioned queue;
- the worker-only database fence locking/revalidating active, nondeleted
  workspace, service principal, `SERVICE` membership with `job:execute`, active
  Agent/published configuration, binding, address, and consent;
- revoked actor/membership/permission resolution reaching only the scoped SMS
  terminalization fallback, failing that database fence, suppressing durably,
  making no provider call, and completing instead of dead-lettering;
- ownership/automation/blocked/opt-out changes suppressing a send, and
  `SENDING` plus `SEND_STARTED` committing before network I/O as the
  irreversible dispatch point;
- one identity-only delivery job and no message text in reliability payloads;
- the provider timeout leaving at least 1000 ms inside the job lease and fixed
  delivery-job timeout;
- authoritative HTTP 429 retrying only within the configured ceiling, other
  explicit 4xx failing permanently, HTTP 408/5xx never retrying, the outbound
  ceiling not exceeding `JOB_MAX_ATTEMPTS`, and infrastructure claim attempts
  remaining distinct from physical delivery attempts;
- synchronous 2xx accepting only a valid SID with `accepted`, `scheduled`,
  `queued`, `sending`, or `sent` and capping at `SENT`; terminal create-response
  states, timeout/interruption, and malformed success becoming
  reconciliation-required with no second provider request;
- attempt-specific callbacks treating the path UUID only as a locator,
  accepting an omitted optional `To` only through the locked attempt graph and
  rejecting a supplied mismatch,
  attaching a provider Message SID after lost-response ambiguity, and remaining
  deduplicated and monotonic; workspace-wide provider-SID collision rejection;
  either callback/response race order preserving the first SID as canonical and
  the later bounded SID/request fingerprint in a conflict hold with linked
  normalized evidence that later callbacks cannot clear; and ignored terminal
  or `PENDING` callbacks never attaching an SID to a never-sent attempt;
- a disabled binding rejecting new inbound/send work while a signed historical
  callback for its existing attempt can still reconcile; and
- canary text, phone numbers, raw forms/responses, authorization values, and
  provider secrets remaining absent from logs, metrics, audits, outbox/job
  payloads, and evaluation artifacts.

## Disable and roll back

1. To stop new inbound/send work while retaining historical callback
   reconciliation, disable the affected binding through the reviewed
   administrative path and stop delivery claims. Keep the isolated webhook API
   running only if its credential and host remain safe; the disabled binding
   accepts only correctly signed, fully matched status callbacks for existing
   attempts.
2. For a full or credential-compromise shutdown, set
   `CHANNEL_PROVIDER=disabled` in both process configurations, stop the isolated
   API and worker, remove/disable Twilio callbacks, and revoke the outbound API
   key and/or webhook Auth Token. Historical callbacks cannot be received while
   the channel API is disabled.
3. Inspect every `PENDING`, `SENDING`, and `RECONCILIATION_REQUIRED` attempt and
   every active/dead job selected by the `channel-delivery.twilio-sms.` queue
   prefix. Do not assume an interrupted send did not reach Twilio.
4. Preserve the disabled binding, contact consent, and all receipt, attempt,
   delivery-event, message, audit, job, and outbox evidence.
5. Restart only Phase-12-capable code with the channel disabled and confirm
   readiness. A pre-Phase-12/schema-35 artifact is incompatible with schema 36.

Do not reverse migration 0036, edit its checksum, delete provider/delivery
evidence, reset attempts, manufacture a callback, or use a new message identity
to bypass reconciliation.

## Deferred work

This phase does not implement:

- public/TLS ingress, proxy trust, WAF/DDoS protection, production boot, or
  distributed channel quotas;
- a binding/contact/consent administration API or unknown-contact onboarding;
- a reconciliation UI, provider status-query worker, or automatic resolution
  of an unknown send;
- MMS, attachments, media scanning, audio/transcription, edits, or deletes;
- WhatsApp, email, a second SMS provider, provider failover, or generalized
  channel plugins;
- campaign/broadcast origination, templates, business hours, marketing policy,
  or automated opt-out keyword processing beyond the stored send-time state;
- managed secrets/workload identity, production retention and deletion,
  billing, SLOs, multi-region operation, or disaster recovery.
