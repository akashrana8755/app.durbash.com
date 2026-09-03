# Phase 7 federated identity and pagination runbook

## Purpose and boundary

Phase 7 adds two provider-neutral product-entry contracts:

1. OIDC access-token verification through one explicitly configured HTTPS
   issuer, audience, and JWKS endpoint; and
2. signed keyset cursors for complete traversal of the three `/api/v1` list
   resources.

This remains a loopback kernel MVP. OIDC mode does not select or operate an
identity provider, supply trusted TLS ingress, or enable production. The model
provider is still `fake`, process limits and metrics are still local, and
`NODE_ENV=production` is rejected. Do not expose the server through a public
tunnel, reverse proxy, load balancer, container port, or shared host.

See [ADR 0013](../adrs/0013-federated-identity-and-cursor-pagination.md)
for the decision and the
[Phase 7 threat model](../security/phase-7-threat-model.md) for the security
boundary.

## Authentication modes

### Local development JWT

The default local flow remains:

```dotenv
AUTH_MODE=dev_jwt
DEV_JWT_ISSUER=durbash-local
DEV_JWT_AUDIENCE=durbash-kernel
DEV_JWT_SECRET=local-only-change-me-32-bytes-minimum-secret
DEV_JWT_TTL_SECONDS=3600
```

Generate a short-lived fixture token with `pnpm auth:token`. This command is
for `dev_jwt` only. Development JWT mode never falls back from, or runs beside,
OIDC mode.

### Provider-neutral OIDC/JWKS

OIDC mode uses these API-process settings:

| Setting                           | Default   | Constraint and purpose                                                        |
| --------------------------------- | --------- | ----------------------------------------------------------------------------- |
| `AUTH_MODE`                       | `dev_jwt` | Set exactly `oidc`.                                                           |
| `OIDC_ISSUER`                     | none      | Required exact HTTPS issuer URI, at most 2048 characters.                     |
| `OIDC_AUDIENCE`                   | none      | Required exact audience for this API, at most 512 characters.                 |
| `OIDC_JWKS_URL`                   | none      | Explicit HTTPS JWKS URL, at most 2048 characters; no discovery/dynamic URL.   |
| `OIDC_ALLOWED_ALGORITHMS`         | `RS256`   | Comma-delimited subset of `RS256,PS256,ES256,EdDSA`; duplicates are rejected. |
| `OIDC_REQUIRED_TOKEN_TYP`         | `at+jwt`  | Exact protected-header `typ`, from 1 through 64 characters.                   |
| `OIDC_CLOCK_TOLERANCE_SECONDS`    | `5`       | Clock tolerance from 0 through 60 seconds.                                    |
| `OIDC_MAX_TOKEN_LIFETIME_SECONDS` | `3600`    | Maximum accepted `exp - iat`, from 60 through 86,400 seconds.                 |
| `OIDC_JWKS_TIMEOUT_MS`            | `5000`    | Remote JWKS timeout from 100 through 30,000 milliseconds.                     |
| `OIDC_JWKS_COOLDOWN_MS`           | `30000`   | Unknown-key and failed-fetch cooldown from 1,000 through 3,600,000 ms.        |
| `OIDC_JWKS_CACHE_MAX_AGE_MS`      | `600000`  | Cache age from 1,000 through 86,400,000 ms; must cover the cooldown.          |

A representative configuration is:

```dotenv
AUTH_MODE=oidc
OIDC_ISSUER=https://identity.example.com/
OIDC_AUDIENCE=https://api.durbash.example
OIDC_JWKS_URL=https://identity.example.com/.well-known/jwks.json
OIDC_ALLOWED_ALGORITHMS=RS256
OIDC_REQUIRED_TOKEN_TYP=at+jwt
OIDC_CLOCK_TOLERANCE_SECONDS=5
OIDC_MAX_TOKEN_LIFETIME_SECONDS=3600
OIDC_JWKS_TIMEOUT_MS=5000
OIDC_JWKS_COOLDOWN_MS=30000
OIDC_JWKS_CACHE_MAX_AGE_MS=600000
```

Keep `HOST=127.0.0.1` and `INTERNAL_HARNESS_ENABLED=false` while exercising
OIDC. The issuer and JWKS URLs must be HTTPS even though the local API listener
is HTTP. Do not weaken URL validation or replace HTTPS with a hosts-file entry
to make a provider work.

The kernel applies a fixed JWKS response safety envelope: 128 KiB of decoded
body data, 32 keys, 24 members per key, 64 UTF-8 bytes per member name, 8 KiB
per string or array item, and eight items per array. These are implementation
safety limits, not environment settings. A provider that exceeds them is
unavailable to the kernel until its published key set is reduced.
Non-success and declared-overlimit response streams are canceled. Any fetch,
HTTP-status, parse, or bounds failure starts the configured process-local
cooldown before another outbound JWKS attempt is allowed.

The access token must have:

- protected `alg`, exact configured `typ`, and a 1-to-128-character `kid`;
- exact `iss` and `aud` claims;
- a 1-to-512-character `sub` plus integer `iat` and `exp`; and
- a UUID `workspace_id` claim signed by that issuer.

Do not configure the IdP to make a user choose an arbitrary `workspace_id`.
The claim must come from reviewed server-side IdP policy. The kernel ignores
token-carried permissions, roles, internal principal IDs, and principal types.

## Provision the external identity mapping

OIDC verification succeeds only when the signed issuer and subject map to one
existing active principal and active membership in the signed active
workspace:

```text
token iss  -> iam.principals.identity_provider
token sub  -> iam.principals.external_subject
workspace  -> iam.workspace_memberships.workspace_id
```

`(identity_provider, external_subject)` is globally unique. Provision and
review that mapping through an owner-controlled identity administration path;
the runtime API has no principal-provisioning endpoint. Never put a mutable
email address in `external_subject`, manufacture a principal from an
unrecognized token, or copy roles/permissions from JWT claims.

Before a rollout, use an authorized administrative read to verify that each
intended tuple resolves exactly once and that the workspace, principal, and
membership are all active. Do not use `durbash_app` with RLS disabled or an
owner credential in the API process to solve a missing mapping.

For each authenticated request, the kernel first verifies the JWT. It then
opens a narrow `durbash_app` transaction, sets only the signed workspace as
transaction-local tenant context, and resolves exact issuer/subject through
the existing forced-RLS tables. Normal actor resolution rechecks current
principal, membership, workspace, role, and permissions in a second tenant
transaction. A suspension, revocation, or absent active mapping returns the
same generic `401` as any other invalid credential. A JWKS/network outage is a
safe retryable `IDENTITY_PROVIDER_UNAVAILABLE` `503`; an unavailable identity
repository is a safe retryable `IDENTITY_RESOLUTION_UNAVAILABLE` `503`.

## Configure pagination cursor signing

The API process uses a dedicated cursor HMAC secret of at least 32 UTF-8 bytes:

```dotenv
API_CURSOR_SECRET=local-only-change-me-32-bytes-minimum-cursor-secret
```

Development and test configuration has an isolated local-only fallback when
this value is absent; `.env.example` sets it explicitly. Treat the fallback as
fixture convenience, not deployable key management. Production configuration
would require an explicit value even though Phase 7 still rejects production
boot.

Do not reuse a JWT, database, provider, or cookie secret. Cursor payloads do
not contain customer fields, but the secret protects tenant/resource binding
and keyset positions from modification. Keep it out of logs, responses,
browser bundles, worker environments, and version control.

One previous verification secret may be supplied during rotation:

```dotenv
API_CURSOR_SECRET=new-current-secret-at-least-32-bytes-long
API_CURSOR_PREVIOUS_SECRET=old-current-secret-at-least-32-bytes-long
```

The current secret signs every new cursor. The optional previous secret only
verifies cursors issued before the rollout and must differ from the current
secret. Rotate in this order:

1. deploy the new secret as `API_CURSOR_SECRET` and the old secret as
   `API_CURSOR_PREVIOUS_SECRET` on every API replica;
2. verify new and in-progress traversals across every replica;
3. retain overlap for the product's documented maximum traversal/restart
   window; and
4. remove the previous secret in a later coordinated deployment.

Removing the previous secret invalidates any remaining old cursor. Clients
must handle `PAGINATION_CURSOR_INVALID` by restarting from the first page.
There is no unbounded key ring or per-cursor database state.

## Product pagination contract

Pagination is available only on:

| Route                                                | Limit             | Order and continuation                                                    |
| ---------------------------------------------------- | ----------------- | ------------------------------------------------------------------------- |
| `GET /api/v1/contacts`                               | default/max `100` | `createdAt` ascending, then `contactId` ascending.                        |
| `GET /api/v1/conversations`                          | default/max `100` | `updatedAt` descending, then `conversationId` ascending.                  |
| `GET /api/v1/conversations/:conversationId/messages` | default/max `500` | Select newest; return page chronological; cursor continues to older rows. |

`limit` must be an integer from `1` through the route maximum. `cursor` must
be a Phase 7 signed cursor no longer than 1024 characters. These routes accept
exactly those two query names. Repeated values, unknown query keys, and tenant
selectors are rejected.

Every list response includes:

```json
{
  "contacts": [],
  "truncated": false,
  "nextCursor": null
}
```

The array key is `contacts`, `conversations`, or `messages` for its route.
`nextCursor` is non-null exactly when `truncated` is `true`. Pass it unchanged
as the next request's `cursor`; do not decode, edit, concatenate, persist it as
authority, or transfer it between resources, conversations, or workspaces.

Example contact traversal:

```bash
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_ACCESS_TOKEN" \
  'http://127.0.0.1:3000/api/v1/contacts?limit=25'

curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_ACCESS_TOKEN" \
  "http://127.0.0.1:3000/api/v1/contacts?limit=25&cursor=$DURBASH_NEXT_CURSOR"
```

URL-encode a cursor when constructing a URL through a general-purpose client.
The emitted value is base64url-safe, but treating all query values as encoded
avoids client-specific parsing mistakes.

Message pagination preserves the earlier response convention: each page is
chronological even though pages are selected from newest to oldest. When the
first response contains messages 901-1000 and its cursor retrieves 801-900,
prepend the older page rather than append it.

The `/internal/*` list routes still reject every query parameter. Their bounded
responses now include `nextCursor: null` because they share the closed response
schema, but the internal harness does not expose cursor traversal.

## Cursor and read semantics

The cursor is a version-1 HMAC-SHA256 authenticated envelope. It is bound to
the resolved workspace and resource kind; a message cursor is also bound to
the conversation. It never overrides authentication, membership, route
permission, transaction-local tenant context, or forced RLS.

List operations use keyset predicates and run at normal read-committed
isolation. They are not materialized snapshots and do not return a total count.
New contacts or messages beyond the current keyset do not cause offset drift,
but a concurrent conversation update can move that conversation across the
timeline. Product consumers should deduplicate by stable object ID and restart
a traversal when their workflow requires a fresh coherent view.

## Verification

For OIDC, cover at least:

- one valid token whose exact issuer/subject/workspace mapping is active;
- wrong issuer, audience, `typ`, algorithm, key ID, signature, workspace, or
  malformed claim;
- missing `sub`, `iat`, `exp`, or `workspace_id`;
- expired, future-issued, and over-lifetime tokens at tolerance boundaries;
- duplicate/unsupported configured algorithms and non-HTTPS URLs;
- revoked principal, suspended membership, suspended/deleting workspace, and
  subject mapped only in another workspace;
- bounded JWKS cache/cooldown configuration, unknown-key and timeout handling,
  exact and over-limit JWKS response/key/member boundaries, and the documented
  overlapping-key rotation procedure; and
- proof that token roles, permissions, internal IDs, `jku`, and `x5u` do not
  affect the resolved actor or key source.

For each product list, verify:

- first, middle, and final pages with `limit=1` and a non-default limit;
- exact order, no duplicate/omitted fixture row, `truncated`, and
  `nextCursor` consistency;
- malformed, oversized, tampered, wrong-resource, wrong-workspace, and—for
  messages—wrong-conversation cursors;
- an unknown `workspaceId` query and duplicate query values fail before the
  service call;
- a valid tenant-A cursor cannot reveal tenant-B rows, including reused object
  IDs; and
- internal routes remain query-free.

Run the complete repository gates:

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
pnpm db:audit
pnpm audit --prod --audit-level high
```

Run the existing deterministic kernel evaluation unchanged. Phase 7 HTTP and
identity behavior belongs to configuration, unit, integration, and security
evidence; it does not change the fake-model scenario corpus or release policy:

```bash
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
```

The candidate evidence must identify a `kernel-mvp-phase7+...` build and the
existing suite version 3/baseline must still pass.

## Triage

### Every OIDC request returns `401`

Check the configured issuer, audience, JWKS URL, allowed algorithm, token
`typ`, and host clock without printing the token. Confirm the token's `kid`
exists in the configured JWKS and that the exact issuer/subject principal and
workspace membership are active. A generic `401` is deliberate; do not add
claim-level details to the response or logs.

### OIDC returns a retryable `503`

`IDENTITY_PROVIDER_UNAVAILABLE` means the configured JWKS dependency could not
be reached or completed safely; check its HTTPS availability, DNS/TLS path,
timeout, cache age, and refresh cooldown without logging provider bodies or
tokens. `IDENTITY_RESOLUTION_UNAVAILABLE` means the configured identity
repository could not complete the mapping lookup; check database readiness,
the application runtime role, statement/lock timeouts, and forced-RLS health.
Do not convert dependency failure into `401`, retry in an unbounded loop, or
fall back to development JWT. Honor the retryable response and restore the
dependency.

### Authentication fails after key rotation

The IdP must publish old and new public keys during an overlap at least as long
as the maximum accepted token lifetime plus operational skew. Issue tokens
with the new `kid`, let caches refresh, and remove the old key only after old
tokens expire. Do not add a symmetric fallback or accept a token-selected key
URL.

### A cursor returns `PAGINATION_CURSOR_INVALID`

Restart from the first page. Then check whether the cursor was copied exactly,
used on the same route/workspace/conversation, remained within 1024
characters, and was signed by the current or configured previous secret. Do
not log the cursor or relax resource/tenant binding to recover a traversal.

### A traversal observes a duplicate or moved conversation

Confirm it was not an exact-page ordering defect. If `updatedAt` changed during
the walk, handle the live-view movement by deduplicating stable IDs and restart
when a coherent refresh is required. Do not replace keyset order with an
unbounded offset or claim snapshot semantics that the API does not provide.

## Rollback and residual risk

OIDC rollout can be rolled back only to `dev_jwt` on a loopback development
instance. Do not use the development secret as a production fallback. Cursor
contract failures should roll back the compatible application artifact and
its current/previous cursor-secret configuration; no database rollback is
needed because Phase 7 adds no migration.

Stateless access tokens remain replayable until expiry unless current
principal or membership state is revoked. JWKS and IdP availability can deny
new authentication. The kernel does not supply identity lifecycle,
provisioning, deprovisioning synchronization, workload identity, TLS ingress,
WAF, distributed limits, centralized telemetry, retention, backups, external
delivery, or live-model evidence. Production boot remains intentionally
disabled.
