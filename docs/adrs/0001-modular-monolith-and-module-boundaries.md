# ADR 0001: Modular monolith and enforced module boundaries

- Status: Accepted
- Date: 2026-08-31

## Context

Phase 0 must prove the kernel's state and security foundations without paying the operational cost of distributed services. The architecture still needs extraction seams: a shortcut that lets one domain reach into another domain's persistence would make later work unsafe and hard to test.

## Decision

Build one TypeScript workspace and one kernel deployable as a modular monolith.

- `apps/kernel` is the composition root and HTTP/process boundary. It may depend on module public APIs.
- `packages/*` own domain and application contracts. A package exposes its supported surface from `src/index.ts`; consumers do not import another package's internal files.
- Domain packages do not depend on HTTP, environment parsing, PostgreSQL clients, queues, or provider SDKs.
- Application services coordinate domain behavior through ports. Infrastructure adapters implement those ports and remain replaceable.
- Cross-module state changes use an application interface or a versioned domain event. A module never writes another module's tables.
- Shared code is limited to stable primitives such as IDs, actor context, results, time, redaction, and event envelopes. `shared` is not a miscellaneous business-logic package.
- Dependency direction is checked in CI with the repository architecture rules.

The authoritative ownership map remains: IAM owns principals and membership; Agent owns agent identity/configuration; Conversation owns threads/messages; CRM owns structured business state; Memory owns durable relationship context; Knowledge owns sources/chunks/retrieval; Tool Runtime owns action validation/execution records; Evaluation owns scenarios and measurements.

## Consequences

Phase 0 stays easy to run and transact locally. Module interfaces require a little ceremony, but boundary violations become reviewable and testable. Extraction into another process remains possible later; it is not a Phase 0 goal.
