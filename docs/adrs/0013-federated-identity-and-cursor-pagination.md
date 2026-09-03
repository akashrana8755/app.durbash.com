# ADR 0013: Provider-neutral federated identity and cursor pagination

- Status: Accepted
- Date: 2026-09-02
- Owners: Kernel, Identity, Security, Product API
- Extends: ADR 0002, ADR 0005, ADR 0012

## Context

Phase 6 created a stable, tenant-scoped `/api/v1` dependency but deliberately
left two product-entry gaps. The only credential verifier was a loopback-only
shared-secret development JWT, and list routes exposed bounded snapshots that
could report truncation without a way to retrieve the remaining records.

Choosing one identity vendor would make the kernel depend on a product or
cloud decision that has not been made. Trusting token-carried roles,
permissions, or internal principal identifiers would also bypass the existing
IAM source of truth. Similarly, offset pagination would become increasingly
expensive and unstable as tenant timelines grow, while an unsigned or
caller-scoped cursor could be mistaken for tenant authority.

Phase 7 therefore adds a provider-neutral OIDC/JWKS verification mode and
complete keyset traversal for the three product list routes. It closes these
two kernel contract gaps without enabling production. The fake model, local
outbox capture, loopback runtime, process-local abuse controls and metrics, and
missing trusted ingress, workload identity, recovery, retention, and
live-provider evidence remain release blockers.

## Decision

### Verify OIDC access tokens against one configured trust anchor

`AUTH_MODE` supports `dev_jwt` and `oidc`. Development JWT behavior remains
unchanged and loopback-only. OIDC mode is configured with one exact issuer,
one exact API audience, and one explicit HTTPS JWKS URL; it does not perform
provider discovery and never follows a token-supplied `jku`, `x5u`, issuer, or
key URL.

OIDC verification requires:

- a Bearer JWT with a `kid` and the configured token `typ`;
- an asymmetric algorithm from the configured allowlist;
- exact issuer and audience matches;
- `sub`, `exp`, `iat`, and signed `workspace_id` claims;
- bounded clock tolerance and token lifetime; and
- successful signature verification through the bounded remote JWKS cache.

The asymmetric algorithm allowlist is closed to `RS256`, `PS256`, `ES256`,
and `EdDSA`; symmetric `HS*` algorithms are never accepted in OIDC mode. JWKS
fetch timeout, refresh cooldown, and cache age are bounded configuration. The
same cooldown also acts as a process-local negative cache after a failed JWKS
fetch or response validation, preventing each unauthenticated request from
immediately retrying an unavailable provider. An unknown key ID may trigger
the library's cooldown-controlled refresh and then fails closed if no
configured key verifies the token. Invalid parsing, signature, claims, key
selection, inactive mapping, or membership returns the same content-free
`AUTHENTICATION_REQUIRED` `401`. A JWKS/network outage returns a safe retryable
`IDENTITY_PROVIDER_UNAVAILABLE` `503`, while an unavailable configured identity repository returns safe retryable
`IDENTITY_RESOLUTION_UNAVAILABLE` `503`; neither response exposes token, key,
provider, subject, or database detail.

The JWKS loader also enforces a fixed local parsing envelope before a key set
enters the verifier cache: at most 128 KiB of decoded response data, 32 keys,
24 members per key, 64 UTF-8 bytes per member name, 8 KiB per string or array
item, and eight items per array. It checks both a declared content length and
the streamed byte count, strips unneeded top-level extensions, and treats an
invalid or over-limit provider response as a retryable dependency failure.
Non-success and pre-read over-limit bodies are canceled so the transport does
not continue consuming an untrusted stream.

The token is not an authorization database. OIDC roles, permissions,
`principal_id`, and `principal_type` claims are ignored. After cryptographic
verification, the kernel maps exact `(issuer, sub)` to the existing
`iam.principals(identity_provider, external_subject)` record within the signed
workspace. That lookup runs in a narrow application-role transaction with
transaction-local workspace context and joins only an active workspace,
active principal, and active membership. The resulting internal principal ID
and type then pass through the normal `ResolveActor` membership transaction,
which rechecks current status, role, permissions, and permissions version.

This design reuses the existing unique identity mapping, forced RLS policies,
and runtime grants. It does not add a bypass-RLS resolver or a
`SECURITY DEFINER` authentication function.

### Keep production disabled

OIDC support establishes a verifier contract; it does not establish an
operated identity system. The kernel remains loopback-only and
`NODE_ENV=production` remains rejected. There is no silent fallback from OIDC
to development JWT, and the worker process does not load OIDC or development
JWT verification material.

Production enablement still requires a selected and operated IdP, issuer and
audience lifecycle, key-rotation and revocation procedures, workload identity,
TLS/trusted ingress, distributed abuse controls and telemetry, a non-fake model
provider, external delivery and reconciliation, retention/privacy controls,
backup/restore evidence, and live-provider release gates.

### Add product-only keyset pagination

The following product routes accept exactly `limit` and `cursor` query
parameters:

| Route                                    | Default/max limit | Stable keyset order                                        |
| ---------------------------------------- | ----------------- | ---------------------------------------------------------- |
| `GET /api/v1/contacts`                   | `100`             | `created_at ASC, contact_id ASC`                           |
| `GET /api/v1/conversations`              | `100`             | `updated_at DESC, conversation_id ASC`                     |
| `GET /api/v1/conversations/:id/messages` | `500`             | newest window selected; each returned page is oldest-first |

The minimum limit is `1`. Unknown query keys, including `workspaceId`, retain
the closed `QUERY_PARAMETERS_NOT_ALLOWED` error. `/internal/*` routes remain
query-free and continue to reject every query parameter.

Each product list response retains its existing item array and `truncated`
field and adds required `nextCursor`. `nextCursor` is non-null exactly when
`truncated=true`; it is `null` on the final page. This is an additive version-1
response change and does not change `X-Durbash-API-Version: 1`. Internal list
responses share the closed response contract and return `nextCursor: null`,
but continue to reject query parameters and cannot traverse cursors.

Cursors are versioned, endpoint-kind-specific, tenant-bound, and—for
messages—conversation-bound. A cursor carries only the minimum keyset position
and binding metadata, is authenticated with HMAC, is encoded as bounded
base64url payload and signature components, and is treated as untrusted input.
One current secret signs cursors; one optional previous secret provides a
bounded verification overlap during rotation. Both are API-only secrets and
must be at least 32 UTF-8 bytes. They are configured as `API_CURSOR_SECRET` and
optional `API_CURSOR_PREVIOUS_SECRET`, which must differ. The transport
contract bounds a cursor to 1024 characters. A cursor is not a bearer
credential, tenant selector, object authorization, total count, or database
snapshot. Malformed, oversized, tampered, wrong-kind, wrong-tenant, or
wrong-conversation cursors receive the same non-retryable
`PAGINATION_CURSOR_INVALID` `400` response before service work.

Contact pages continue after `(created_at, contact_id)`. Conversation pages
continue after `(updated_at, conversation_id)` using descending timestamp and
ascending ID semantics. A message cursor identifies the oldest tuple in the
current newest-first selection; the next request walks to older sequence/ID
tuples, while the response page is reversed into chronological order for
compatibility. Consumers prepend later message pages to the history already
displayed.

Pagination is a live, read-committed traversal. Inserts before or after the
current keyset do not incur offset-scan cost, but concurrent updates—especially
to `conversation.updated_at`—can move a row across a page boundary. The API
does not promise snapshot isolation or a total count. Consumers that require a
materialized snapshot must deduplicate by stable object ID and restart the
walk under their own policy.

### Reuse schema version 32

No Phase 7 database migration is required. Migration 0032 already supplies
the exact contact and conversation workspace-leading timeline indexes, and
`messages_conversation_timeline_idx` from migration 0016 covers
`(workspace_id, conversation_id, sequence_number, message_id)`. The existing
IAM schema already has the unique external-identity mapping and active
membership relationships required by OIDC resolution. The kernel migration
compatibility version therefore remains `32`; an empty migration is not added
merely to mirror a phase number.

## Consequences

The kernel can verify standards-based asymmetric access tokens without
selecting an identity vendor, while authorization remains grounded in current
database state. JWKS overlap permits signing-key rotation without sharing a
private signing secret with the kernel, and a suspended membership or revoked
principal stops a newly authenticated request even if its JWT has not expired.

Product clients can completely traverse bounded contact, conversation, and
message collections without offset scans or caller-selected tenant scope. A
signed cursor prevents position and binding metadata from being modified, but
does not replace route permission checks or forced RLS.

The design still accepts the replay window of a stateless access token until
expiry or database-side principal/membership revocation. JWKS availability and
rotation mistakes can deny authentication, and refresh controls are local to a
process. Pagination signing-key rotation needs a coordinated rollout policy;
after the one-key verification overlap, retiring the previous key invalidates
cursors issued under it. Live keyset reads can observe concurrent mutations
and intentionally provide no snapshot guarantee.

Phase 7 is therefore a production-entry foundation, not production approval.
The Phase 6 operational and deployment residual risks remain in force until
separate architecture decisions and evidence explicitly close them.
