# Internal harness and Phase 1–9 workbench

## Purpose

The harness is a developer diagnostic surface, not a product UI. Its Phase 0
cards display the raw JSON needed to debug foundation wiring. Its Phase 1
workbench browses seeded tenant CRM/conversation state, accepts a local message,
polls the resulting AgentRun, and displays permission-projected context and
state trace JSON. Phase 9 retrieval rows include the actual lexical/hybrid/
fallback strategy, component versions, embedding hash/failure code, and bounded
channel counts; raw vectors are never projected.

| Endpoint                          | Auth   | Meaning                                          |
| --------------------------------- | ------ | ------------------------------------------------ |
| `GET /health/live`                | Public | The HTTP process is alive.                       |
| `GET /health/ready`               | Public | Required dependencies are ready for traffic.     |
| `GET /internal/whoami`            | Bearer | Server-resolved principal and workspace context. |
| `GET /internal/agents`            | Bearer | Seeded agents visible in that workspace.         |
| `GET /internal/foundation/status` | Bearer | Foundation/database/module status.               |

The Phase 1 workbench uses:

| Endpoint                                    | Required permission                   | Meaning                                                                                                 |
| ------------------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `GET /internal/contacts`                    | `crm:read`                            | Tenant contacts and supported CRM fields.                                                               |
| `GET /internal/conversations`               | `conversation:read`                   | Local tenant conversations.                                                                             |
| `GET /internal/conversations/:id/messages`  | `conversation:read`                   | Persisted local message timeline.                                                                       |
| `POST /internal/conversations/:id/messages` | `conversation:write`, `agent:execute` | Idempotently admit one inbound message and AgentRun.                                                    |
| `GET /internal/agent-runs/:id`              | `conversation:read`                   | Poll counters, status, and safe failure code.                                                           |
| `GET /internal/agent-runs/:id/trace`        | `agent:trace`                         | Read bounded projected execution/state trace; CRM/knowledge/memory sections have additional read gates. |

All internal routes must be absent unless `INTERNAL_HARNESS_ENABLED=true`.
Phase 1 routes additionally require `PHASE1_ENABLED=true`. Enabled routes still
require a valid token and operation permissions.

## Phase 1 workbench behavior

After a token is selected, the workbench loads the tenant's first 100 contacts
and conversations, selects a seeded conversation, and loads up to 500 persisted
messages. One submission generates a fresh local channel-message ID and
idempotency key, then sends normalized text to the selected conversation. The
exact idempotency-replay check must reuse both stable values; an independent
channel-replay check may use a new idempotency key with the original
channel-message ID and text. A new harness submission intentionally creates
new values.

The workbench polls run status every 800 ms and stops at a terminal state or
after 60 seconds. It refreshes messages on terminal status and shows run steps,
model/tool counts, CRM candidate count, Memory candidate count, and
state-processing-run count. The Retrieval counter opens the projected run
records in the trace JSON; a seeded policy-2 turn should show `HYBRID`, while an
embedding/index degradation should show `LEXICAL_FALLBACK` with its failure
code. Phase 3 post-turn state processing is a separate job, so refresh the
harness once if its state run is not yet present. The trace JSON includes the
bounded state decision only after that job commits. See the
[canonical-flow runbook](phase1-canonical-flow.md) for the expected fixture and
the [Phase 3 runbook](phase3-state-intelligence.md) for decision semantics, and
the [Phase 9 runbook](phase9-hybrid-knowledge-retrieval.md) for retrieval trace
and fallback interpretation.

The harness does not provide state-policy activation, candidate approval,
Memory review/correction, or retry controls. Policy selection stays in immutable
published agent configuration, and the workbench remains a read/submit
diagnostic surface.

## Token handling

Choose one source in the harness:

- **No token:** only public health requests run.
- **`VITE_DEV_TOKEN`:** optional build-time local token; the option is disabled when blank.
- **Custom token:** pasted into the password field and stored in browser local storage after **Save token & refresh**.

The token is sent only as `Authorization: Bearer …`. There is deliberately no workspace/tenant input; browser-provided tenant identity would not be authoritative.

To remove the locally persisted token, choose **Clear stored token**. Also clear site storage before sharing a browser profile or screen recording.

## API routing

`VITE_API_BASE_URL` selects an explicit API origin. If it is blank, the harness calls its own origin and the Vite development proxy forwards `/health` and `/internal` to `VITE_PROXY_TARGET` (default `http://127.0.0.1:3000`).

## Common failures

- **Health network error:** kernel is not listening, the configured base URL is wrong, or cross-origin policy blocks the explicit API origin.
- **Readiness unavailable:** inspect the response body; liveness can remain healthy while PostgreSQL or migrations are unavailable.
- **Internal 404:** set `INTERNAL_HARNESS_ENABLED=true`; for Phase 1 routes also set `PHASE1_ENABLED=true`; then restart the kernel. Disabled routes intentionally look absent.
- **Internal 401:** token is missing, expired, malformed, or signed with a different local secret.
- **Internal 403:** authentication succeeded but membership/operation authorization failed. Trace subsections can be empty or state counts/decisions can be redacted when their domain read permission is absent. Do not work around it by adding a workspace header.
- **Run remains `CREATED`:** enable the worker and run `KERNEL_PROCESS_MODE=all` (or a separate worker process); inspect the `agent-turns` queue and worker logs.
- **Run fails:** inspect its safe `failureCode` and projected events. The MVP intentionally fails an expired partial run rather than replaying uncertain side effects.
- **State run is absent after response completion:** refresh after the separate `post-turn` job. If the job exhausts retries, inspect the sanitized failed state-processing trace rather than resubmitting the customer message.
- **Wrong workspace shown:** stop. Decode only for diagnosis, then verify token issuance and server-side membership resolution. Never override the workspace from the harness.

Run the deterministic browser smoke with:

```bash
pnpm --filter @durbash/harness test:e2e
```
