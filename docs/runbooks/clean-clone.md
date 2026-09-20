# Clean-clone setup

This is the shortest supported path from a fresh checkout to the kernel through
Phase 12 guarded SMS support. The phase contracts are:

- Phase 0 foundation and tenant/database boundaries:
  [database-security runbook](database-security.md);
- Phase 1 vertical slice:
  [canonical-flow runbook](phase1-canonical-flow.md);
- Phase 2 context intelligence:
  [context-intelligence runbook](phase2-context-intelligence.md);
- Phase 3 state intelligence:
  [state-intelligence runbook](phase3-state-intelligence.md);
- Phase 4 reliable internal actions:
  [agent-actions runbook](phase4-agent-actions.md);
- Phase 5 deterministic release evaluation:
  [kernel-evaluation runbook](phase5-kernel-evaluation.md);
- Phase 6 product and operational hardening:
  [hardening runbook](phase6-hardening.md);
- Phase 7 federated identity and cursor pagination:
  [identity-and-pagination runbook](phase7-federated-identity-and-pagination.md);
- Phase 8 bounded model gateway and durable attempt policy:
  [model-gateway runbook](phase8-model-gateway.md);
- Phase 9 tenant-safe hybrid Knowledge retrieval:
  [hybrid-retrieval runbook](phase9-hybrid-knowledge-retrieval.md);
- Phase 10 governed asynchronous Knowledge ingestion:
  [governed-ingestion runbook](phase10-governed-knowledge-ingestion.md);
- Phase 11 controlled OpenAI provider:
  [controlled-provider runbook](phase11-controlled-openai-provider.md); and
- Phase 12 guarded Twilio SMS:
  [SMS delivery runbook](phase12-twilio-sms-delivery.md).

This remains a loopback development kernel. Completing this guide is not
production-deployment evidence.

## Prerequisites

- Git
- Node.js 24
- Corepack
- Docker with Compose v2
- free local ports `3000`, `5173`, and `5432`

## Bootstrap

```bash
git clone <repository-url> app.durbash.com
cd app.durbash.com
corepack enable
corepack prepare pnpm@11.23.0 --activate
pnpm install --frozen-lockfile
cp .env.example .env
pnpm db:up
pnpm db:migrate
pnpm db:seed
pnpm db:audit
```

The current kernel artifact requires exact database schema version 36. A
successful migration applies immutable migrations through
`0036_twilio_sms_channel.sql`; `pnpm db:audit` verifies the recorded names and
checksums. Drain schema-35 API and worker processes before applying migration
0036, then restart only a schema-36 artifact after the release gates pass.

All credentials in `.env.example` are local-only defaults. Change them if the database is reachable by any other machine. Never commit `.env`.

Generate a short-lived development token:

```bash
pnpm auth:token
```

Copy the printed token into the harness's **Custom token** control, or set `VITE_DEV_TOKEN` in `.env` before starting Vite. The harness persists a custom token only in the current browser profile.

The default `.env.example` enables the internal workbench, worker, and local
outbox dispatcher. Published seed configuration version 7 opts newly admitted
runs into context policy 2, state policy 1, tool-registry version 2, and
Knowledge retrieval policy 2. Policy selection is not an environment flag.
Published version 6 is the lexical-Knowledge rollback snapshot; version 5 also
retains tool-registry version 1. Use the phase runbooks above for each
immutable selection and rollback boundary.

The seed and clean-clone path remain `fake/scripted-phase1` with
`CHANNEL_PROVIDER=disabled`; they perform no provider egress and need no
OpenAI or Twilio credential. Phase 11 live-model mode must use separate
API/worker processes, a dedicated worker-only credential, explicit
egress/project/region/retention declarations, and a separately published
matching immutable Agent configuration. Phase 12 Twilio SMS also requires
separate API/worker processes, explicit live-channel and data-egress
acknowledgments, a webhook Auth Token isolated to the API, and a restricted API
key plus matching `TWILIO_SERVICE_PRINCIPAL_ID` authority selector isolated to
the worker. Its Account SID, API key SID, and principal ID derive the hashed SMS
delivery queue `channel-delivery.twilio-sms.<partition-hash>`. Do not enable
either provider as part of bootstrap, and do not expose the loopback server
through a tunnel or proxy.

## Run

```bash
pnpm dev
```

- Kernel API: `http://localhost:3000`
- Harness: `http://localhost:5173`

Public checks:

```bash
curl --fail-with-body http://localhost:3000/health/live
curl --fail-with-body http://localhost:3000/health/ready
```

Protected check (use the token printed by `pnpm auth:token`):

```bash
export DURBASH_DEV_TOKEN='<development-token>'
curl --fail-with-body \
  -H "Authorization: Bearer $DURBASH_DEV_TOKEN" \
  http://localhost:3000/internal/whoami
```

Do not send a workspace header or query parameter. The API derives workspace scope from the verified token and membership.

## Verify the repository

With PostgreSQL running, migrated, and seeded:

```bash
pnpm format:check
pnpm lint
pnpm architecture:check
pnpm typecheck
pnpm test:unit
pnpm test:integration
pnpm test:security
NODE_ENV=test \
ALLOW_KERNEL_EVALUATION_MUTATIONS=true \
EVALUATION_DATABASE_URL=postgres://durbash_migrator:durbash_migrator_dev@localhost:5432/durbash \
pnpm eval:smoke
pnpm build
```

The kernel evaluation requires the application, worker, migration, and explicit
evaluation URLs to use `durbash_app`, `durbash_worker`, and
`durbash_migrator` as appropriate against the same loopback `durbash` database.
Every URL must use the same canonical host and an explicit port. The evaluator
validates that topology before connecting, verifies the dedicated seeded
evaluation fixture, claims only its exact job/event IDs, and cleans only a
fully verified private per-run graph. The opt-in is authorization for that
command; never persist it as `true` in `.env`. Prefix `pnpm run ci` with the
same three environment variables when running the combined local gate.

The Phase 2-5 and Phase 9 adapters inside that smoke suite are deterministic;
most do not use PostgreSQL. The command-local mutation authorization is still
required because the suite runs the Phase 0 foundation fixture and the Phase 10
durable-ingestion fixture. The latter executes HTTP admission, exact job/outbox
processing, fenced publication, polling, and PostgreSQL hybrid retrieval twice,
then removes its verified private graph. It does not treat directly injected
chunks as ingestion evidence. The optional Phase 11 live-model command is
separate from bootstrap, CI, and this deterministic baseline.

The committed deterministic baseline version 11 is `kernel-smoke` suite version
8 with 32 scenarios, 46 run executions, 510 passing assertions, and 36 passing
semantic judgements. Its registered Phase 12 channel scenario runs twice and
exercises signed ingress,
product-route exclusion, server-owned tenant/contact and worker/binding
authority, atomic admission, complete worker-only database send fencing,
API-only inbound binding/contact fencing with post-lock permission,
configuration, and consent reads plus current `job:execute` autonomous-run gating,
revoked-authority terminal suppression, durable `SENDING` before dispatch, the
provider-timeout margin, authoritative-429-only retry, synchronous
acceptance-status allowlisting/`SENT` cap, ambiguous-send reconciliation,
attempt-specific monotonic callbacks (including disabled-binding historical
receipts, workspace-wide SID collision rejection, symmetric canonical-first
provider-SID conflict holds with linked normalized evidence, and
ignored-terminal identity preservation), and content-safe evidence through an
injected transport/emulator. The suite/build/fixture metadata and baseline were
promoted together only after the complete candidate gate and baseline diff were
reviewed. A live Twilio request is never part of clean-clone, CI, or the
deterministic baseline.

The browser test needs a one-time Playwright browser install:

```bash
pnpm --filter @durbash/harness exec playwright install chromium
pnpm --filter @durbash/harness test:e2e
```

## Stop

```bash
pnpm db:down
```

`db:down` stops the stack but preserves the named PostgreSQL volume. Database
reset is deliberately restricted to a query-override-free loopback connection
to database `durbash` as `durbash_migrator`, and requires an explicit
destructive-operation opt-in:

```bash
ALLOW_DATABASE_RESET=true pnpm db:reset
```

Confirm no needed local data remains before using it.
