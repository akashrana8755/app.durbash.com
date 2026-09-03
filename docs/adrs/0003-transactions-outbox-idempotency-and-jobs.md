# ADR 0003: Transactions, outbox, idempotency, and durable jobs

- Status: Accepted
- Date: 2026-08-31

## Context

Agent runs and provider calls are retried, workers may crash after performing work, and database writes can race. "Exactly once" delivery cannot be assumed. State and emitted work must not disagree.

## Decision

Use PostgreSQL as the Phase 0 reliability boundary.

### Atomic mutations

A business mutation, its append-only audit record, and any `infra.outbox_events` or `infra.jobs` rows are inserted in one tenant-scoped transaction. Publishing to an external system never occurs inside the business transaction. Consumers accept at-least-once delivery.

### Idempotency and inboxes

Side-effecting commands require a stable key scoped by workspace and operation. `infra.idempotency_keys` stores a canonical request fingerprint and the terminal response. Reusing a key with different input is a conflict; a completed matching request returns the stored result. `infra.inbox_receipts` deduplicates external messages per workspace and consumer.

### Outbox and jobs

Workers claim eligible rows with short leases and `FOR UPDATE SKIP LOCKED`, commit the claim, perform bounded work, then record success or a sanitized failure. A crashed worker leaves a lease that can expire and be reclaimed. Retries use bounded exponential backoff and `available_at`; exceeding `max_attempts` moves work to `DEAD_LETTER`. A dedupe key prevents duplicate logical work where the producer can supply one.

Handlers are idempotent even when a row is delivered more than once. External providers receive the stable idempotency key when supported; otherwise the adapter reconciles provider state before repeating an uncertain write.

### Ownership and observability

Domain modules create events/jobs through ports; only infrastructure adapters know the tables. Payloads are versioned, JSON-serializable contracts. Claims, attempts, lease owner, completion, and redacted last error are observable. Operators may retry dead work only after understanding its side effects.

## Consequences

The kernel avoids a message broker in Phase 0 while retaining correct crash/retry semantics. The database becomes a deliberate throughput boundary; moving dispatch to a broker later preserves the event and idempotency contracts.
