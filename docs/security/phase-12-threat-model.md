# Phase 12 guarded Twilio SMS threat model

## Scope and security objective

Phase 12 adds one guarded, text-only Twilio SMS transport to the local kernel.
It implements the first-real-channel milestone in the canonical
[Durbash Conversation Runtime Architecture](../Durbash_Conversation_Runtime_Architecture_v0.1.docx)
(pages 6–12 and 19–21) and the decision in
[ADR 0018](../adrs/0018-controlled-twilio-sms-channel.md). All earlier tenant,
identity, AgentRun, Tool Runtime, database, worker-fence, HTTP-bound, and
production-disable controls remain authoritative.

The security objective is to accept only authenticated provider forms, derive
tenant scope only from server-owned channel bindings, persist an inbound
message before reasoning, and send only after current ownership and consent
checks. A network outcome that could hide provider acceptance must be held for
reconciliation instead of retried. Delivery state must remain distinct from
message persistence and AgentRun completion.

This threat model does not authorize an internet-facing listener, public
tunnel, reverse proxy, or production deployment. `HOST` remains loopback-only
and `NODE_ENV=production` remains unconditionally rejected.

## Protected assets

- tenant-scoped SMS text, contact phone numbers, conversation identity, and
  participant association;
- the server-owned mapping from Twilio account and destination number to one
  workspace, service principal, Agent, and contact address;
- Twilio's webhook Auth Token, the worker's restricted API key SID/secret, and
  worker-only service principal authority selector;
- current conversation ownership, automation mode, contact-address status,
  consent, and opt-out state;
- provider receipt, inbound Message, AgentRun, delivery attempt, delivery
  event, job, audit, and outbox integrity;
- the distinction among persisted, sent, delivered, failed, suppressed, and
  reconciliation-required states; and
- logs, metrics, errors, audit metadata, job/outbox payloads, tests, and reports
  that must not contain customer content or provider secrets.

## Trust boundaries

1. Twilio submits an untrusted form and signature to a dedicated webhook route.
   This route is outside product Bearer authentication but is not trusted until
   signature and configured-account validation succeed.
2. The API process owns only the webhook Auth Token. It authenticates the exact
   canonical URL and complete bounded form before normalization or tenant
   resolution.
3. The narrow database resolver maps the verified Twilio account and
   destination E.164 address to one server-owned binding. It can locate a
   disabled binding for historical status reconciliation, while inbound
   admission separately requires `ACTIVE`. Provider input never supplies
   workspace, principal, contact, Agent, or internal IDs.
4. The application transaction sets the resolved workspace/service actor, then
   API-only definer fences lock and revalidate current workspace, principal,
   membership, Agent/configuration, binding, contact/address, and consent
   authority. Post-lock policy values govern whether an autonomous AgentRun/job
   is allowed. The same transaction persists receipt, conversation/message,
   optional AgentRun/job, audit, and event state under forced RLS.
5. The isolated worker claims a tenant-owned
   `channel-delivery.twilio-sms.<partition-hash>` job only when its configured
   Account SID, API key SID, and service principal ID derive that exact queue.
6. A worker-only database fence locks and revalidates the nondeleted active
   workspace, service principal, `SERVICE` membership with `job:execute`, active
   Agent and published configuration, binding, address, and consent alongside
   the job and conversation policy checks. It commits `SENDING` as the
   irreversible dispatch point. Only then does the worker use its restricted
   API key across the HTTPS boundary to the fixed Twilio Messages endpoint.
7. Signed status callbacks cross back through the attempt-specific webhook
   boundary. The path delivery-attempt ID locates a candidate record but grants
   no authority; signature, account, binding, addressing, and provider-identity
   checks govern any update.
8. Operational projections are lower-trust outputs and receive only bounded,
   content-safe identities, states, hashes, and codes.

## Priority threats, controls, and residual risk

| Threat                                                                                                     | Implemented control                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Residual risk / required response                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| An attacker posts a forged inbound message or delivery state                                               | Both endpoints require one bounded `X-Twilio-Signature`; validation uses the exact configured canonical HTTPS URL and complete form with the API-only Auth Token. The form Account SID must equal configuration. Authentication failure occurs before persistence.                                                                                                                                                                                                                                                                                                                                                                     | Protect and rotate the Auth Token. A compromised token can forge provider traffic; disable the channel and treat every affected event as suspect.                                                                                                                                                                                                |
| A proxy/Host header changes the URL used for signature validation                                          | The signed URL is built only from canonical `TWILIO_WEBHOOK_BASE_URL`, the fixed route, and for status callbacks the validated delivery-attempt path segment. Forwarded host/protocol and request query data are ignored; query parameters are rejected.                                                                                                                                                                                                                                                                                                                                                                               | The configured callback must match exactly. Phase 12 has no trusted proxy/header policy and therefore remains loopback-only.                                                                                                                                                                                                                     |
| A valid form chooses a victim workspace                                                                    | Workspace scope is resolved from the globally unique server-owned `(TWILIO, AccountSid, destination E.164)` route through a narrow definer function. Payload tenant, actor, contact, Agent, or binding selectors do not exist.                                                                                                                                                                                                                                                                                                                                                                                                         | Incorrectly provisioned bindings remain an administrative risk. Review both Account SID and destination before activation.                                                                                                                                                                                                                       |
| An authenticated product user bypasses the webhook and injects an SMS message                              | Product `/messages` admission locks the conversation and accepts only channel `LOCAL`. An SMS conversation fails closed before Message or AgentRun creation; signed provider ingress is the only Phase 12 SMS admission path.                                                                                                                                                                                                                                                                                                                                                                                                          | Future operator-originated or omnichannel message APIs need a separate authority and consent design; do not relax this guard for convenience.                                                                                                                                                                                                    |
| The same phone number crosses tenants                                                                      | Contact addresses are qualified by workspace and channel binding; conversation identity and foreign keys remain workspace-leading. A visible address is not a global contact identity.                                                                                                                                                                                                                                                                                                                                                                                                                                                 | An operator can still provision the wrong contact under a binding. Provisioning remains a reviewed administrative action.                                                                                                                                                                                                                        |
| Unknown provider identity creates CRM state                                                                | New inbound admission requires an active pre-provisioned binding and active contact-channel address. The runtime does not create or merge an unknown contact/address.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Unknown legitimate senders are not onboarded automatically. Keep the event rejected/ignored according to the closed handler outcome; do not bypass the policy with direct runtime writes.                                                                                                                                                        |
| Webhook replay creates duplicate messages or AgentRuns                                                     | `provider_events` has a provider/account/event uniqueness key and immutable payload fingerprint. Exact replay returns the original result; changed content under the same provider identity is an integrity conflict. Message and AgentRun admission is in the same tenant transaction.                                                                                                                                                                                                                                                                                                                                                | Twilio signatures do not add a Durbash timestamp window. Durable idempotency handles repeated provider events; database availability is required before acknowledging successful processing.                                                                                                                                                     |
| Authority, config, address, or consent changes after inbound route resolution                              | The resolver is only a locator. An API-only binding-authority fence locks and revalidates workspace, service principal, membership, active Agent/current published config, and binding before they are re-selected. A second API-only fence locks the binding, active contact, and address before address/consent is re-selected. Locks remain through the inbound transaction. Current `job:execute` and `OPTED_IN` are required for autonomous execution.                                                                                                                                                                            | A known inbound Message can be retained without autonomous execution after permission loss or opt-out. A policy change committed after the admission transaction cannot retroactively recall that committed inbound event.                                                                                                                       |
| Form parsing, media, or oversized text exhausts resources or bypasses validation                           | Only the form media type is registered in the encapsulated webhook plugin. Body, signature, parameter count/name/value, E.164 IDs, text bytes, status, and error codes are bounded. `NumMedia` other than zero is rejected.                                                                                                                                                                                                                                                                                                                                                                                                            | Limits are process-local and not an edge/WAF control. Public volumetric protection remains deferred.                                                                                                                                                                                                                                             |
| API process can send SMS or worker can forge webhook events                                                | `KERNEL_PROCESS_MODE=all` is rejected. API configuration retains only `TWILIO_WEBHOOK_AUTH_TOKEN`; worker configuration retains only the restricted API key SID/secret and worker-only `TWILIO_SERVICE_PRINCIPAL_ID`. Mode-inapplicable values are scrubbed before validation.                                                                                                                                                                                                                                                                                                                                                         | A host administrator or compromised process manager can still inject or read multiple secrets/authority values. Production workload identity and managed secrets are deferred.                                                                                                                                                                   |
| A library silently consumes a master/ambient Twilio credential                                             | `TWILIO_AUTH_TOKEN`, `TWILIO_API_KEY`, and `TWILIO_API_SECRET` are forbidden and scrubbed in every runtime mode. The adapter receives explicit credentials.                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Future dependencies must be reviewed for additional ambient credential discovery before adoption.                                                                                                                                                                                                                                                |
| An AgentRun sends after authority revocation, human takeover, automation disablement, blocking, or opt-out | The worker-only send fence locks and revalidates the active/nondeleted workspace, active service principal, active `SERVICE` membership with `job:execute`, active Agent/published configuration, binding, address, and consent. The handler also rechecks current ownership, automation, conversation, credential, and opt-out policy. Denial becomes durable `SUPPRESSED` evidence with no provider call.                                                                                                                                                                                                                            | The committed `SENDING` transition is the irreversible dispatch point. A policy change serialized before it suppresses; a later change cannot recall a request that may be in flight.                                                                                                                                                            |
| A worker claims delivery work provisioned for another provider authority                                   | The queue is `channel-delivery.twilio-sms.<partition-hash>`, where the hash covers the binding Account SID, API key SID reference, and normalized service principal ID. Finalization derives it from server-owned binding data and the worker registers only the queue derived from its deployment authority, preventing another account/key/principal partition from claiming the job.                                                                                                                                                                                                                                                | Queue partitioning limits accidental/cross-deployment claims; access to the same database plus correctly matched authority still requires the send-time binding and policy fences.                                                                                                                                                               |
| A worker or mismatched deployment credential sends through another binding                                 | Before send, the handler requires a `SERVICE` membership actor authenticated by `API_KEY`, requires its principal ID and worker-only `TWILIO_SERVICE_PRINCIPAL_ID` to equal the binding service principal, and matches configured Account SID and API key SID to the binding account and credential reference. Any mismatch is durably `SUPPRESSED` before transport.                                                                                                                                                                                                                                                                  | A correctly matched but compromised API-key secret can still send within provider permissions. Revoke the key, disable the binding/channel, and reconcile affected attempts.                                                                                                                                                                     |
| Revoked channel authority causes claimed work to retry until `DEAD_LETTER`                                 | Only for a guarded SMS queue and only when normal actor resolution reports missing authentication or `job:execute`, Phase0Worker supplies a terminalization-only actor. It grants no send authority: the worker-only database fence revalidates the actual principal/membership state, returns false, and the handler durably records `CHANNEL_AUTHORITY_SUPPRESSED` before completing the job.                                                                                                                                                                                                                                        | This is not a general authentication bypass. Other resolution/handler failures retain normal retry/dead-letter handling, and the fallback must remain scoped to the queue-specific principal.                                                                                                                                                    |
| A stale/reclaimed worker commits or repeats a send                                                         | Every handler transition checks tenant context plus current job owner, lease version, and PostgreSQL lease expiry. The fenced transaction commits Message/attempt `SENDING` and `SEND_STARTED` before network I/O. A reclaimed `SENDING` attempt becomes `RECONCILIATION_REQUIRED` rather than dispatching again.                                                                                                                                                                                                                                                                                                                      | No database transaction spans network I/O. An interruption after the irreversible dispatch point is therefore intentionally ambiguous.                                                                                                                                                                                                           |
| A normal provider deadline consumes the delivery fence before its result is recorded                       | Startup requires `TWILIO_INVOCATION_TIMEOUT_MS + 1000 <= min(JOB_LEASE_MS, 30000)`, where 30 seconds is the fixed channel-delivery job timeout. The reserved second is for the fenced result transaction.                                                                                                                                                                                                                                                                                                                                                                                                                              | Scheduler/database latency can still consume the margin. Treat a lost fence as ambiguity, not permission to retry, and tune the lease conservatively.                                                                                                                                                                                            |
| Timeout/crash causes a duplicate outbound SMS                                                              | Connection failure, timeout, interruption after possible dispatch, oversized response, or malformed success becomes `RECONCILIATION_REQUIRED`. Automatic retry stops and the original logical/attempt identity is preserved.                                                                                                                                                                                                                                                                                                                                                                                                           | Phase 12 has no provider lookup reconciler or manual-resolution UI. An operator must investigate without inventing success or generating a replacement key.                                                                                                                                                                                      |
| A provider error is retried even though acceptance is possible                                             | Only an authoritative bounded HTTP 429 response is automatically retryable, and only within the configured attempt ceiling. `TWILIO_MAX_OUTBOUND_ATTEMPTS` cannot exceed `JOB_MAX_ATTEMPTS`. Infrastructure `attempt_count` is never used as a physical delivery `attempt_number`; a new number follows only an authoritative retryable result. Other explicit 4xx fail permanently; HTTP 408, every 5xx, and ambiguous outcomes do not enter the retry path.                                                                                                                                                                          | Provider behavior is an external dependency. Re-review classifications on API-version/provider-contract changes.                                                                                                                                                                                                                                 |
| A create response overstates delivery or terminal outcome                                                  | A synchronous 2xx is accepted only with a valid Message SID and provider status `accepted`, `scheduled`, `queued`, `sending`, or `sent`, and always advances only to `SENT`. `DELIVERED`, `READ`, and terminal provider states require an authenticated callback. A terminal state returned by the create endpoint is invalid/ambiguous and becomes `RECONCILIATION_REQUIRED`.                                                                                                                                                                                                                                                         | Provider delivery receipts are assertions by Twilio, not proof that a human read the message. SMS `READ` support may be unavailable in practice.                                                                                                                                                                                                 |
| Duplicate, out-of-order, premature, or terminal callbacks corrupt identity/state                           | Callback identity is deduplicated, delivery events are append-only, and the closed transition function ignores stale/regressive states. Twilio receives `StatusCallback` only after durable `SENDING`, so a callback against `PENDING` is retained as ignored evidence without state change or SID attachment. Terminal state and `DELIVERED → READ` semantics are monotonic, and other ignored transitions also never run provider-ID attachment.                                                                                                                                                                                     | A valid signature authenticates the callback but does not establish a causal provider dispatch. A signed later failure can legitimately terminalize an earlier nonterminal state only after dispatch; inspect ordered normalized evidence during disputes.                                                                                       |
| Callback and synchronous response identify different provider messages                                     | Whichever valid path arrives first keeps its SID as canonical `provider_message_id`; a later contradictory signed-callback or accepted response SID is retained separately. Both race orders hold Message/attempt state in `RECONCILIATION_REQUIRED` with bounded request/fingerprint evidence and a safe conflict code. Later callbacks cannot clear the hold, and callback-originated conflicts emit linked normalized evidence without raw payloads.                                                                                                                                                                                | This can indicate provider inconsistency or identity mix-up. Phase 12 has no automatic or manual-resolution endpoint; preserve both identities and escalate.                                                                                                                                                                                     |
| An attacker treats a callback path ID as authorization to update another workspace or attempt              | `deliveryAttemptId` is only a validated locator included in the exact signed URL and normalized receipt identity/fingerprint. The API also resolves the verified Account SID/business address to the server-owned binding, requires the located attempt in that workspace/binding, and locks its existing contact address even if subsequently blocked. An omitted optional `To` cannot select an address; a supplied `To` must match that locked value. A provider Message SID already attached to any other delivery attempt or Message in the resolved workspace is rejected. Composite tenant keys and forced RLS remain in force. | An unguessable UUID is not the control. Cross-workspace opaque SID aliasing would require Twilio to violate SID uniqueness or compromise of a shared Account Auth Token; the signed attempt URL, route/address checks, tenant UOW, RLS, and FKs still prevent reading or updating the other tenant. No global definer oracle exists in Phase 12. |
| Disabling a binding or send path discards authoritative historical delivery evidence                       | The resolver and callback revalidation allow an `ACTIVE` or `DISABLED` binding for a signed callback tied to an existing attempt. New inbound admission and the worker's pre-send fence still require `ACTIVE`.                                                                                                                                                                                                                                                                                                                                                                                                                        | Fully disabling the channel/API also stops receipt ingestion. Preserve provider evidence and choose explicitly whether the isolated webhook API remains available during a controlled drain.                                                                                                                                                     |
| A lost send response prevents a legitimate callback from being reconciled                                  | The attempt-specific callback can attach the signed provider Message SID to the located `RECONCILIATION_REQUIRED` attempt after all account/binding/address/conflict checks pass, then apply only a permitted monotonic transition.                                                                                                                                                                                                                                                                                                                                                                                                    | Phase 12 still has no provider lookup reconciler or manual-resolution UI; an absent callback leaves the attempt held.                                                                                                                                                                                                                            |
| Raw message or provider data leaks through reliability/observability                                       | Jobs and outbox events contain identity only. Receipt/delivery tables store normalized identifiers, hashes, closed states/codes, and timestamps—not raw forms/responses. Logs, metrics, audits, errors, and reports exclude text, addresses where not explicitly authorized, authorization headers, tokens, secrets, and unsafe provider error messages.                                                                                                                                                                                                                                                                               | The tenant-scoped `messages` row intentionally stores SMS text. Database access, backup, retention, and erasure remain governed by existing controls and deferred production policy.                                                                                                                                                             |
| Runtime roles bypass tenant or evidence constraints                                                        | New tables use workspace-leading composite identities, workspace-qualified foreign keys, enabled and forced RLS, exact column grants, immutable receipt identity, and append-only delivery-event triggers. The API cannot update worker-owned provider request/fingerprint evidence, and neither runtime role can target the trigger-owned timestamp; the worker retains only the request/fingerprint fields it writes. The binding resolver and inbound/send fences have fixed search paths and narrow API-only or worker-only execution grants.                                                                                      | Owner/migrator credentials remain privileged. Do not use them as an operational reconciliation shortcut.                                                                                                                                                                                                                                         |
| Enabling Twilio accidentally exposes the kernel publicly                                                   | Channel configuration does not change the loopback host or production-boot checks. The runbook explicitly forbids a tunnel/proxy as part of Phase 12 activation.                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Real inbound callbacks cannot reach an unexposed loopback process. Trusted TLS ingress, edge limits, proxy trust, certificate lifecycle, and deployment authorization require a future phase.                                                                                                                                                    |

## Security invariants

1. `CHANNEL_PROVIDER=disabled` makes no Twilio request and retains no Twilio
   credential or service-principal authority selector in runtime configuration.
2. Twilio mode never runs with `KERNEL_PROCESS_MODE=all` or
   `NODE_ENV=production`, and never binds the kernel to a non-loopback host.
3. The API never retains the outbound API key or worker service principal
   selector; the worker never retains the webhook Auth Token.
4. No webhook-derived value is tenant authority. Tenant scope comes only from
   the verified account/destination binding.
5. No unknown sender creates a contact, address, or workspace binding.
6. Product `/messages` admission cannot append to an SMS conversation; signed
   provider ingress is its only inbound admission path.
7. One provider event identity and fingerprint produce at most one inbound
   Message and at most one AgentRun/job.
8. Inbound admission locks current binding authority and contact/address
   consent through commit, then re-selects policy under those locks. Current
   `job:execute` and `OPTED_IN` are required for autonomous execution.
9. An inbound Message commits before its AgentRun can reason.
10. An outbound SMS has a durable `PENDING` message, attempt, append-only event,
    and identity-only job before transport begins.
11. Finalization and worker registration derive the same authority queue from
    Account SID, API key SID, and service principal ID. The send actor must be
    the binding's `SERVICE`/`API_KEY` principal and those configured authority
    values must match the binding.
12. The worker-only database fence locks and revalidates the active, nondeleted
    workspace; active service principal; active `SERVICE` membership containing
    `job:execute`; active Agent and published configuration; active binding and
    address; and opted-in consent before transport.
13. The Phase 0 channel terminalization fallback cannot authorize a send. It
    only permits a guarded SMS job with revoked actor authority to reach the
    database fence, record `CHANNEL_AUTHORITY_SUPPRESSED`, and complete instead
    of dead-lettering.
14. Message/attempt `SENDING` and `SEND_STARTED` commit before network I/O as
    the irreversible dispatch point. A reclaimed `SENDING` attempt is held for
    reconciliation, never resent.
15. A synchronous 2xx accepts only a valid provider SID and status `accepted`,
    `scheduled`, `queued`, `sending`, or `sent`, and advances only to `SENT`.
    `DELIVERED`, `READ`, and terminal provider states require a signed callback;
    a terminal create response is reconciliation-held.
16. A possibly accepted request is never automatically retried.
17. Delivery callbacks are authenticated for the exact attempt-specific URL,
    deduplicated, tenant/binding/address-bound, provider-identity-conflict
    checked, and monotonic. Their path ID is a locator, never authorization.
    Because Twilio callback fields vary, `To` may be absent; the locked attempt
    graph then supplies the expected contact address, while a supplied `To`
    must match it exactly. A disabled binding can accept only such historical
    receipt processing; it cannot admit a new inbound message or send.
18. Whichever callback/response SID is first remains canonical; a contradictory
    later SID is retained separately with a response fingerprint in
    `RECONCILIATION_REQUIRED`. Both race orders remain held despite later
    callbacks.
19. A callback against `PENDING` is ignored because Twilio cannot receive its
    attempt-specific URL before durable `SENDING`; it cannot change state or
    attach a provider SID. Other ignored callbacks likewise never attach a SID,
    including to a terminal never-sent attempt whose SID remains null.
20. Raw webhook/provider bodies, message content, credentials, and unsafe error
    strings never enter job/outbox payloads, receipt/delivery evidence,
    telemetry, or general audit metadata.
21. A stale worker cannot advance delivery state after losing its lease.
22. The provider timeout leaves at least 1000 ms inside both the current job
    lease and the fixed 30-second delivery-job timeout for fenced result
    persistence.

## Required evidence

Release review must include, without assuming that a listed command has run:

- configuration tests for disabled defaults, exact opt-ins, process isolation,
  SID/URL/bound validation, forbidden aliases, credential/authority-selector
  scrubbing, `TWILIO_MAX_OUTBOUND_ATTEMPTS <= JOB_MAX_ATTEMPTS`, and the 1000 ms
  provider-timeout/lease persistence margin;
- adapter tests for exact URL signatures, changed signatures, duplicate form
  fields, text/media limits, fixed endpoint, restricted authentication,
  redirects, response bounds, synchronous acceptance-status allowlisting and
  `SENT` cap, terminal create-response rejection, explicit failures, and
  ambiguous outcomes;
- route tests for raw form preservation, signature/header/body/query bounds,
  closed content types, content-safe errors, and rejection of product-message
  admission for SMS conversations;
- database integration tests for binding/contact resolution, cross-workspace
  collisions, exact replay, changed-fingerprint conflict, atomic admission,
  API-only binding/contact fence ACLs, deterministic revocation/consent
  blocking with post-lock policy reads, current `job:execute` gating, forced
  RLS, exact grants, worker-only send-fence locking/revalidation, and immutable
  delivery evidence;
- worker tests for identity-only payloads, queue isolation across
  account/key/principal partitions, exact SERVICE/API_KEY binding authority,
  Account/API-key SID reference matching, complete workspace/principal/
  membership/permission/Agent/configuration/binding/address/consent fencing,
  the SMS-only revoked-authority terminalization fallback, durable `SENDING` as
  the pre-network irreversible point, authoritative-429-only retry, independent
  infrastructure/physical attempt counters, permanent explicit 4xx rejection,
  ambiguous 408/5xx/timeout/crash handling, attempt ceilings, and no blind
  resend;
- callback tests for malformed/unknown/cross-tenant attempt locators, an
  omitted optional `To`, a supplied mismatching `To`, duplicate
  and out-of-order status, wrong account/binding/address, workspace-wide
  conflicting provider Message SID, both callback/response race orders with
  matching and contradictory SIDs, persistent conflict holds with linked
  normalized evidence, `PENDING` callback causal rejection, ignored callbacks
  not attaching an SID, terminal-state preservation, attachment of the
  provider SID after a lost send response, disabled-binding historical
  reconciliation, and resolution of known ambiguity; and
- content canaries proving that raw forms/responses, SMS text, addresses,
  tokens, secrets, and unsafe provider errors do not enter logs, metrics,
  audit/outbox/job payloads, or evaluation reports.

## Incident response

### Suspected credential exposure

1. Disable `CHANNEL_PROVIDER` and stop both isolated processes.
2. Revoke/rotate the affected Auth Token or restricted API key at Twilio.
3. Preserve content-safe process, provider, job, receipt, and attempt evidence;
   do not copy customer text or secrets into the incident channel.
4. Identify which process and time range held the credential.
5. Reconcile provider Message SIDs and affected attempts before any restart.
6. Re-enable only after configuration, binding, consent, and callback URL
   review.

### Unexpected or duplicate SMS

1. Disable the binding/channel and stop automatic delivery claims.
2. Preserve the original job ID, message ID, delivery attempt ID, logical key,
   provider Message SID and conflicting SID if present, response fingerprint,
   timestamps, and closed error/status codes.
3. Determine whether the provider accepted the original request. Do not enqueue
   another message or change the logical key while the result is unknown.
4. Establish whether the relevant authority/policy change serialized before or
   after the durable `SENDING`/`SEND_STARTED` commit, then check callback and
   response ordering. A later revocation cannot recall an in-flight request.
5. Treat missing evidence, cross-workspace routing, or a blind resend as a
   release-blocking security incident.

### Unexpected content in telemetry

Stop affected processes, preserve the restricted artifact, rotate credentials
if a secret may be present, remove unsafe access, and fix the projection before
re-enabling the channel. Redaction after logging is not equivalent to preventing
the write.

## Deferred controls and residual risk

Phase 12 deliberately leaves the following unresolved:

- trusted public TLS ingress, proxy/header policy, WAF/DDoS protection,
  distributed rate limits, and production boot;
- managed workload identity, centralized secret storage/rotation, and
  provider-account control attestation;
- a tenant-facing binding/contact/consent administration API;
- unknown-contact creation, identity merge, number reassignment, and reopen
  timeout policy;
- automated provider lookup and operator UI for reconciliation-required sends;
- MMS/media scanning, storage, transcription, edits, deletes, WhatsApp, email,
  templates, campaign sending, and marketing compliance;
- fleet-wide idempotency, quotas, billing, multi-region failover, SLOs,
  retention/erasure/legal hold, and disaster recovery; and
- proof of handset delivery, human readership, carrier behavior, or production
  provider reliability.
