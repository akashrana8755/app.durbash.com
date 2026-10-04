import { sql } from "kysely";
import { tenantDatabase } from "@durbash/infra/postgres";
import {
  applicationFailure,
  type ActorContext,
  type TenantUnitOfWork,
} from "@durbash/shared";

export interface LoanProviderBudget {
  windowMs: number;
  requests: number;
  tokens?: number;
}
/** Shared reservations prevent API, messaging and OCR processes from each
 * independently consuming the entire configured provider allowance. */
export class PostgresLoanProviderBudget {
  constructor(
    private readonly unitOfWork: TenantUnitOfWork,
    private readonly actor: () => Promise<ActorContext>,
  ) {}
  async reserve(
    key: string,
    cost: { requests: number; tokens?: number },
    budget: LoanProviderBudget,
  ): Promise<void> {
    validateKey(key);
    if (
      !Number.isSafeInteger(cost.requests) ||
      cost.requests < 1 ||
      !Number.isSafeInteger(cost.tokens ?? 0) ||
      (cost.tokens ?? 0) < 0 ||
      !Number.isSafeInteger(budget.windowMs) ||
      budget.windowMs < 1000 ||
      !Number.isSafeInteger(budget.requests) ||
      budget.requests < 1 ||
      (budget.tokens !== undefined &&
        (!Number.isSafeInteger(budget.tokens) || budget.tokens < 1))
    )
      throw new Error("Invalid provider reservation");
    if (
      cost.requests > budget.requests ||
      (budget.tokens !== undefined && (cost.tokens ?? 0) > budget.tokens)
    ) {
      throw applicationFailure({
        code: "LOAN_PROVIDER_REQUEST_TOO_LARGE",
        category: "DEPENDENCY",
        retryable: false,
        safeMessage:
          "The request exceeds the configured provider budget; adjust its size or the configured budget.",
      });
    }
    const actor = await this.actor();
    const retryAfterMs = await this.unitOfWork.withActor(
      actor,
      async (scope) => {
        const db = tenantDatabase(scope);
        await sql`INSERT INTO loan.messaging_provider_budgets(workspace_id,budget_key,window_started_at) VALUES(${scope.workspaceId}::uuid,${key},clock_timestamp()) ON CONFLICT DO NOTHING`.execute(
          db,
        );
        const row = (
          await sql<{
            request_count: string;
            token_count: string;
            expired: boolean;
            window_remaining_ms: number;
            block_remaining_ms: number;
          }>`SELECT request_count::text,token_count::text,
          window_started_at + ${budget.windowMs} * interval '1 millisecond' <= clock_timestamp() AS expired,
          GREATEST(0,EXTRACT(EPOCH FROM (window_started_at + ${budget.windowMs} * interval '1 millisecond' - clock_timestamp())) * 1000)::double precision AS window_remaining_ms,
          GREATEST(0,EXTRACT(EPOCH FROM (blocked_until - clock_timestamp())) * 1000)::double precision AS block_remaining_ms
          FROM loan.messaging_provider_budgets WHERE workspace_id=${scope.workspaceId}::uuid AND budget_key=${key} FOR UPDATE`.execute(
            db,
          )
        ).rows[0]!;
        const requests = row.expired ? 0 : Number(row.request_count);
        const tokens = row.expired ? 0 : Number(row.token_count);
        const exhausted =
          requests + cost.requests > budget.requests ||
          (budget.tokens !== undefined &&
            tokens + (cost.tokens ?? 0) > budget.tokens);
        if (row.block_remaining_ms > 0 || exhausted)
          return Math.max(
            row.block_remaining_ms,
            exhausted ? row.window_remaining_ms : 0,
          );
        await sql`UPDATE loan.messaging_provider_budgets SET window_started_at=CASE WHEN ${row.expired} THEN clock_timestamp() ELSE window_started_at END,request_count=${requests + cost.requests},token_count=${tokens + (cost.tokens ?? 0)} WHERE workspace_id=${scope.workspaceId}::uuid AND budget_key=${key}`.execute(
          db,
        );
        return null;
      },
    );
    if (retryAfterMs !== null) throw providerThrottled(retryAfterMs);
  }
  async block(key: string, milliseconds: number): Promise<void> {
    validateKey(key);
    if (!Number.isFinite(milliseconds) || milliseconds < 0)
      throw new Error("Invalid provider backoff");
    const actor = await this.actor();
    const bounded = Math.max(1000, Math.min(300000, milliseconds));
    await this.unitOfWork.withActor(actor, async (scope) => {
      await sql`INSERT INTO loan.messaging_provider_budgets(workspace_id,budget_key,blocked_until)
        VALUES(${scope.workspaceId}::uuid,${key},clock_timestamp()+${bounded}*interval '1 millisecond')
        ON CONFLICT(workspace_id,budget_key) DO UPDATE SET blocked_until=GREATEST(loan.messaging_provider_budgets.blocked_until,EXCLUDED.blocked_until)`.execute(
        tenantDatabase(scope),
      );
    });
  }
}
function validateKey(key: string): void {
  if (!key || key.length > 128) throw new Error("Invalid provider budget key");
}
export function providerThrottled(retryAfterMs = 60000) {
  return Object.assign(
    applicationFailure({
      code: "LOAN_PROVIDER_THROTTLED",
      category: "DEPENDENCY",
      retryable: true,
      safeMessage:
        "Provider capacity is temporarily occupied; queued work will retry.",
      details: {
        retryAfterMs: Number.isFinite(retryAfterMs)
          ? Math.max(1, Math.min(300000, Math.ceil(retryAfterMs)))
          : 60000,
      },
    }),
    { providerAttempted: false },
  );
}
