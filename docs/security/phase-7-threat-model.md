# Phase 7 federated identity and pagination threat model

- Status: Accepted for the local MVP
- Date: 2026-09-02
- Scope: provider-neutral OIDC/JWKS verification, external-subject mapping,
  signed `/api/v1` keyset cursors, cursor-key rotation, and schema-32 reuse
- Extends: [Phase 6 threat model](phase-6-threat-model.md) and
  [ADR 0013](../adrs/0013-federated-identity-and-cursor-pagination.md)

## Security objective

Phase 7 must accept an asymmetrically signed identity-provider access token
without letting the token become the authorization source of truth. A
cryptographically verified issuer/subject/workspace claim is only an identity
candidate; exact internal principal mapping, active membership, role, and
permissions remain current database facts protected by transaction-local
tenant context and forced RLS.

Product callers must be able to traverse every bounded list page without
offset scans or a cursor becoming tenant authority. A cursor must be bounded,
authenticated, versioned, resource-bound, tenant-bound, and unable to weaken
normal authentication, permission, composite-key, or RLS checks.

This objective does not authorize production or public exposure. The local
listener, fake model, process-local controls, local outbox capture, and Phase 6
residual risks remain. OIDC verification is one production-entry component,
not an operated IdP, TLS ingress, workload-identity, revocation, provisioning,
or incident-response system.

## Assets

- OIDC issuer, audience, JWKS URL, allowed algorithms, required token type,
  clock/lifetime limits, and JWKS cache/refresh limits.
- Access-token signatures, headers, subject, workspace claim, issue/expiry
  times, and the fact that a credential was accepted or rejected.
- The unique `(identity_provider, external_subject)` principal mapping and
  active workspace/principal/membership state.
- Internal principal type, role, permissions, permissions version, and actor
  identity.
- JWKS public keys, key IDs, cache state, refresh state, and key-rotation
  overlap.
- `API_CURSOR_SECRET`, optional `API_CURSOR_PREVIOUS_SECRET`, and cursor HMAC
  verification state.
- Cursor version, resource/workspace/conversation bindings, and keyset
  positions.
- Tenant contacts, conversations, messages, stable object identifiers, and
  their timeline order.
- API availability under malformed credentials, unknown key IDs, oversized
  cursors, page walking, and concurrent timeline changes.

Bearer tokens and cursor signing secrets are credentials. Cursors contain no
customer field or message content, but their tenant/resource bindings and
timeline positions are operational metadata and must not be logged as raw
query values. Identity mappings, workspace/principal IDs, and authentication
timing are also operationally sensitive.

## Trust boundaries and data flow

1. An untrusted Authorization header reaches the configured authenticator.
   There is exactly one active authentication mode; OIDC never falls back to a
   development secret.
2. OIDC mode accepts keys only from one configured HTTPS JWKS URL. The verifier
   fixes issuer, audience, algorithms, and token type and applies bounded
   clock, lifetime, request-timeout, cache-age, and refresh-cooldown rules. A
   bounded streaming loader rejects excessive response bytes, keys, members,
   member names, string values, and array values before caching the key set.
   It cancels rejected streams and negatively caches dependency failures for
   the configured process-local cooldown.
3. Only after signature and claim validation, the signed workspace UUID and
   exact `(issuer, sub)` cross the database mapping boundary. A short
   `durbash_app` transaction sets `(workspace_id, NULL)` as transaction-local
   context and joins one active principal, active membership, and active
   workspace under existing forced RLS.
4. Normal actor resolution crosses a second tenant transaction and rechecks
   the mapped internal principal, principal type, workspace, membership, role,
   permissions, and permissions version.
5. A product list request crosses the query contract. Only `limit` and
   `cursor` are declared; tenant authority still comes only from the actor.
6. The cursor verifier accepts one current or optional previous API-only HMAC
   secret. It verifies the signature, version, resource kind, workspace and
   optional conversation binding, payload schema, and length before using a
   keyset position.
7. The repository crosses the normal tenant transaction and applies a bounded
   keyset predicate using workspace-leading indexes and forced RLS. The
   response emits a new cursor only when another bounded row exists.

The OIDC verifier, explicitly configured JWKS origin, external-identity
resolver, actor resolver, cursor codec, route schema, tenant unit of work,
runtime database role, reviewed migrations, and forced-RLS policies are
trusted code. Tokens, protected headers, claims, JWKS network responses,
cursor strings, query values, IDs, database contents, and concurrent product
traffic are untrusted.

## Priority threats and controls

| Threat                                                                        | Mitigation and required evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Residual risk                                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Algorithm confusion turns an OIDC public key into a symmetric secret          | OIDC accepts only a configured subset of `RS256`, `PS256`, `ES256`, and `EdDSA`; `HS*`, `none`, duplicates, and unsupported configured algorithms fail closed. The verifier fixes algorithms independently of the token. Unit tests cover allowed and forbidden combinations.                                                                                                                                                                                                                                                                                                                                     | A vulnerability in the JWT/JWK library or an incorrectly expanded future allowlist remains high impact. Dependency review and audit remain required.                                                                                                                                                                                                                        |
| A token selects an attacker-controlled key or issuer                          | Issuer, audience, and HTTPS JWKS URL are explicit configuration. The verifier ignores token `jku`, `x5u`, issuer-selected discovery, and any embedded key source; `kid` only selects within the configured JWKS. Tests prove alternate key URLs and issuers have no effect.                                                                                                                                                                                                                                                                                                                                       | Compromise of the configured IdP, its DNS/TLS path, or its JWKS publication can mint or deny credentials. Certificate and network policy are outside the local kernel.                                                                                                                                                                                                      |
| A valid token for another API or token class is accepted                      | Exact audience and protected-header `typ` are required, with `at+jwt` as the default. Issuer, `sub`, `iat`, `exp`, and signed workspace are mandatory; lifetime and clock tolerance are bounded.                                                                                                                                                                                                                                                                                                                                                                                                                  | IdP misconfiguration can issue an overly broad audience or wrong workspace claim. The kernel cannot prove the upstream authorization process that created a signed claim.                                                                                                                                                                                                   |
| Token roles, permissions, principal ID, or type bypass current IAM state      | These claims are ignored. Exact issuer/subject maps to an existing internal principal; actor resolution reads current principal type, active membership, role, permissions, and version from PostgreSQL on every request. Tests inject elevated token claims and assert no authority change.                                                                                                                                                                                                                                                                                                                      | A compromised principal mapping or database administrator can still grant authority. Provisioning and change-review controls remain external.                                                                                                                                                                                                                               |
| A signed workspace claim maps a subject into the wrong tenant                 | The resolver sets only the signed workspace as transaction-local context, queries exact issuer/subject, requires active membership in that same active workspace, and returns a generic `401` otherwise. Normal actor resolution rechecks the mapped workspace/principal pair. Cross-tenant tests reuse subjects/object IDs and include a subject active only elsewhere.                                                                                                                                                                                                                                          | The IdP is trusted to issue the correct workspace claim. A valid user in several workspaces needs a reviewed upstream workspace-selection policy.                                                                                                                                                                                                                           |
| The pre-actor mapping query becomes a broad tenant data read                  | It runs as `durbash_app`, with a signed workspace and null principal in one short transaction, and returns only internal principal ID/type from an exact issuer/subject join. Existing FORCE RLS remains enabled; no owner/BYPASSRLS/`SECURITY DEFINER` resolver is added. Database tests prove the runtime role and foreign-workspace denial.                                                                                                                                                                                                                                                                    | Trusted query code can regress to a broader projection. RLS permits membership-derived principal visibility inside the selected workspace, so query shape and response projection remain security-sensitive.                                                                                                                                                                |
| Principal or membership revocation races token mapping                        | Actor resolution immediately rechecks current active workspace/principal/membership state in its own tenant transaction. No business operation begins until that recheck succeeds.                                                                                                                                                                                                                                                                                                                                                                                                                                | Revocation can occur after actor resolution but before a later business transaction. Each request is bounded, but there is no continuous session revocation or token introspection.                                                                                                                                                                                         |
| A stolen stateless token is replayed                                          | Expiry and maximum lifetime are mandatory; current database principal, workspace, or membership revocation blocks subsequent actor resolution. Tokens are never logged or stored by the kernel.                                                                                                                                                                                                                                                                                                                                                                                                                   | Until expiry or database revocation, a stolen token remains a bearer credential. There is no `jti` denylist, introspection, proof-of-possession, device binding, or IdP session logout callback.                                                                                                                                                                            |
| Unknown `kid` traffic or an excessive key set exhausts JWKS/network resources | Key fetch timeout, unknown-key/failed-fetch cooldown, and cache max age are bounded. The streaming loader caps decoded bytes, key count, members, names, strings, and arrays before jose validates or caches the key set, and cancels non-success or pre-read rejected bodies. A successful bounded refresh with no verifying key is invalid authentication; a JWKS/network or bounds failure produces safe retryable `IDENTITY_PROVIDER_UNAVAILABLE` `503` and starts a process-local negative cooldown. Responses emit no token/key/provider detail. Boundary/cancellation/cooldown tests cover these controls. | Bounds, success caches, and negative caches are process-local. The HTTP implementation may buffer a transport-level chunk before the application byte counter sees it. A fleet multiplies refresh traffic after each replica's cooldown, and an IdP outage can deny new or cache-expired authentication. Distributed request limiting and circuit-breaking remain deferred. |
| Key rotation creates an acceptance gap or accepts a retired key too long      | IdP operations publish old and new public keys during an overlap longer than maximum token lifetime plus skew. Unknown-key refresh is bounded and exact `kid` selection is required. The runbook defines staged verification.                                                                                                                                                                                                                                                                                                                                                                                     | Incorrect IdP timing, stale caches, or clock drift can deny valid traffic. Cache behavior is not a revocation channel for an already issued token.                                                                                                                                                                                                                          |
| Authentication errors become a subject, membership, or key oracle             | Invalid parse, signature, claim, key selection, absent/inactive mapping, revocation, and membership failures share one content-free `AUTHENTICATION_REQUIRED` `401` and Bearer challenge. JWKS/network outages use safe retryable `IDENTITY_PROVIDER_UNAVAILABLE` `503`; repository outages use `IDENTITY_RESOLUTION_UNAVAILABLE` `503`. Logs exclude tokens, raw URLs, claims, key material, provider bodies, and database detail.                                                                                                                                                                               | Status class intentionally distinguishes invalid credentials from dependency availability. Timing and aggregate responses may reveal coarse IdP/JWKS/database health; centralized telemetry and side-channel analysis are not present.                                                                                                                                      |
| A caller edits a cursor to skip scope checks or select another tenant         | The HMAC covers version, kind, workspace, conversation binding, and keyset position. Verification uses the server-resolved actor and configured API secret before service work. The cursor never sets transaction context; normal permission checks and forced RLS still apply. Tampering or binding mismatch returns `PAGINATION_CURSOR_INVALID`.                                                                                                                                                                                                                                                                | Cursor secrecy is not required and valid cursors may be replayed by the same authorized actor. A compromised signing secret can mint positions but cannot by itself authenticate a principal or bypass RLS.                                                                                                                                                                 |
| A valid cursor is replayed on another route, tenant, or conversation          | Endpoint kind and workspace are mandatory signed bindings; message cursors also bind conversation ID. Unit/integration/security tests attempt every cross-binding combination and reused object ID.                                                                                                                                                                                                                                                                                                                                                                                                               | A cursor can be shared among principals who are independently authorized for the same workspace/resource. There is no per-principal cursor binding because membership authorization is evaluated on each request.                                                                                                                                                           |
| Cursor signing-key rotation causes a fleet split or indefinite key retention  | New cursors use `API_CURSOR_SECRET`; only one `API_CURSOR_PREVIOUS_SECRET` may verify an older generation. Both have a minimum 32-byte bound. The runbook requires a coordinated all-replica rollout and later removal.                                                                                                                                                                                                                                                                                                                                                                                           | During a mixed deployment, replicas with inconsistent current/previous secrets can intermittently reject cursors. Removing the previous key intentionally forces remaining traversals to restart.                                                                                                                                                                           |
| Malformed or oversized cursors consume CPU/memory or leak parser details      | Route schemas bound cursors to 1024 characters and limits to each route's closed integer range. The decoder requires the version-1 base64url payload/signature form, validates a closed payload before query construction, and maps every failure to one safe `400`. Fuzz/boundary tests cover invalid encoding, JSON, signatures, values, and extra fields.                                                                                                                                                                                                                                                      | Valid high-rate page walking still consumes authenticated read capacity. Process-local principal limits are containment, not a distributed quota.                                                                                                                                                                                                                           |
| Pagination reintroduces a caller-selected workspace query                     | Product routes accept exactly `limit` and `cursor`; unknown or repeated query keys, including `workspaceId`, fail before service invocation. Workspace binding is checked against the resolved actor. Internal routes remain query-free.                                                                                                                                                                                                                                                                                                                                                                          | Future filters/sorts will require the same closed-schema and tenant-authority review.                                                                                                                                                                                                                                                                                       |
| Keyset queries degrade into tenant-wide scans                                 | Limits are fixed per route, one extra row proves truncation, and exact workspace-leading indexes support contacts, conversations, and messages. No count or offset query is added. Integration tests walk multiple small pages; production-volume plan evidence remains a later gate.                                                                                                                                                                                                                                                                                                                             | Contact projections still load bounded related fields, and data distribution/table growth can change query plans. There is no per-response byte budget or production load/capacity evidence.                                                                                                                                                                                |
| Concurrent changes cause duplicates, skips, or misleading snapshot claims     | The contract states live read-committed semantics, exact tie-breaker order, no total count, and no snapshot guarantee. Clients deduplicate by stable ID and restart when coherence matters. Message pages preserve chronological order while walking toward older tuples.                                                                                                                                                                                                                                                                                                                                         | A conversation whose `updated_at` changes can cross a page boundary during traversal. Keyset order limits offset drift but cannot make a mutable live timeline immutable.                                                                                                                                                                                                   |
| Production is enabled because OIDC exists                                     | OIDC remains loopback-only in Phase 7, the fake provider is the only model implementation, and production configuration fails closed. ADR, runbook, tests, and build identity state the deferred gates.                                                                                                                                                                                                                                                                                                                                                                                                           | A future maintainer can remove a guard. Production enablement requires a separate decision, threat model, operated-provider evidence, and deployment controls.                                                                                                                                                                                                              |

## Security invariants

- OIDC mode never accepts `HS*`, `none`, an unconfigured algorithm, missing
  `kid`, a token-selected key URL, a non-HTTPS configured issuer/JWKS URL, or a
  token outside the configured time bounds.
- OIDC never falls back to `dev_jwt`; worker processes load neither API
  authenticator credentials nor cursor signing secrets.
- Token roles, permissions, internal principal IDs, and principal types never
  become actor authority.
- Exact issuer/subject and signed workspace must resolve to an active
  principal, membership, and workspace under the application role and forced
  RLS before normal actor resolution runs.
- Authentication failure detail, tokens, JWT claims, raw JWKS bodies, cursor
  secrets, and raw cursor query strings never enter API errors or generic logs.
- Invalid credentials and absent/inactive mappings share one `401`; JWKS or
  repository outages fail separately with content-safe retryable `503`
  dependency codes and never fall back to weaker authentication.
- A cursor never supplies workspace authority. It must verify against the
  resolved actor's workspace, expected resource, and expected conversation
  before its keyset is used.
- Only the current cursor secret signs. At most one previous secret verifies;
  both are API-only and at least 32 UTF-8 bytes.
- Product pagination accepts only `limit` and `cursor`; internal list routes
  remain query-free.
- For product list responses, `nextCursor !== null` exactly when
  `truncated=true`; a final page always returns `nextCursor: null`.
- Contact, conversation, and message traversal uses its documented total
  order, bounded limit, one-row lookahead, and workspace-leading index.
- Pagination makes no snapshot, stable-total, or total-count claim.
- Production boot and non-loopback exposure remain disabled in Phase 7.

## Validation evidence and release blockers

Unit evidence covers authentication-mode/configuration bounds; local
asymmetric-signature verification; fixed issuer, audience, type, key ID,
expiry, workspace, and lifetime checks; ignored token authority; inactive
mapping; generic invalid authentication; classified JWKS and repository
failures; and exact/over-limit JWKS body, key, member, and string boundaries.
JWKS loader units also cover response-body cancellation and failed-fetch
cooldown suppression.
Cursor units cover deterministic encoding, HMAC tamper detection,
workspace/resource/conversation bindings, malformed input, wrong keys, and
current/previous-key rotation.

Database integration evidence covers exact issuer/subject matching through an
active application-role tenant membership and foreign-workspace denial under
forced RLS. HTTP integration walks a PostgreSQL microsecond contact boundary,
all conversation pages, and older chronological message pages, and checks
wrong-workspace and wrong-resource cursor denial plus terminal response state.
The broader existing integration and security suites, catalog audit, migration
gate, harness E2E, and deterministic evaluation must also remain green. No new
owner function, runtime grant, policy, or migration is expected.

The deterministic kernel evaluation suite remains version 3 because OIDC and
HTTP pagination do not alter model behavior, fixtures, adapters, judges, or
release policy. Its unchanged baseline must pass and the candidate evidence
must identify `kernel-mvp-phase7+...`.

Any accepted symmetric/dynamic-key OIDC token, token-derived authorization,
foreign-workspace identity mapping, detailed auth oracle, cursor-secret leak,
cross-tenant/resource cursor acceptance, unbounded list, caller-selected
tenant, missing final-page invariant, foreign row, production boot, or
non-loopback exposure is release-blocking.

## Incident posture

For suspected token acceptance or mapping failure, stop product traffic,
preserve content-safe request/trace IDs and IdP key/config change history,
revoke or suspend the affected principal/membership, and coordinate IdP token
and key revocation. Do not print tokens, switch to `dev_jwt`, accept a second
issuer, broaden algorithms, or run the API as an owner to diagnose it.

For a JWKS outage or rotation incident, confirm the configured HTTPS origin,
published key IDs, cache timing, token issue/expiry window, and host clock.
Restore the reviewed key overlap. Do not accept an embedded key, disable
signature validation, or raise cache/cooldown bounds without a reviewed abuse
analysis.

For a cursor-binding or traversal incident, rotate the cursor secret using the
current/previous procedure if compromise is suspected, require clients to
restart, preserve the exact route/workspace/request identifiers and safe
cursor hash, and verify forced RLS plus keyset predicates. Never log the raw
cursor, weaken HMAC/bindings, add a workspace override, or replace the query
with an unbounded scan.

See the
[Phase 7 runbook](../runbooks/phase7-federated-identity-and-pagination.md)
for configuration, verification, rotation, triage, and rollback.

## Explicit MVP limitations and residual risk

- No IdP is selected, operated, monitored, or connected to a provisioning and
  deprovisioning lifecycle. The kernel only implements a verifier and mapping
  contract.
- Stateless access tokens have no introspection, `jti` denylist,
  proof-of-possession, device binding, or logout callback. Current database
  revocation and short expiry are the available controls.
- JWKS cache, cooldown, and request limits are process-local. There is no
  fleet-wide refresh coordination, external circuit breaker, or IdP SLO.
- The API remains loopback HTTP. Trusted TLS ingress, network policy, WAF,
  workload identity, secret manager integration, and production credentials
  are absent.
- Cursor HMAC keys are configuration secrets with one previous-key overlap;
  there is no KMS-backed signing, per-tenant key, expiry, or server-side cursor
  revocation.
- Pagination is live/read-committed. Concurrent mutable timeline changes can
  move rows; no materialized snapshot or total count is available.
- Existing process-local limits, aggregate metrics authorization, retention,
  backups/restore, external delivery/reconciliation, fake provider, and
  multi-host/region limitations from Phase 6 remain.

Production boot remains intentionally disabled. A separate production ADR and
threat model must select and evidence the IdP, trusted ingress, workload and
secret identity, distributed controls, telemetry, recovery, retention,
external integrations, and live model/provider behavior.
