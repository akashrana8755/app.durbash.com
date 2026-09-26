import type { ActorContext } from "@durbash/shared";

export interface ReconcileLoanResponse {
  readonly turnId: string;
  readonly reconciliationId: string;
  readonly outcome: "CONFIRMED_SENT" | "CANCELLED";
  readonly providerMessageId?: string;
  readonly reason: string;
}
export interface LoanResponseHttpService {
  getTurn(actor: ActorContext, turnId: string): Promise<unknown>;
  reconcile(
    actor: ActorContext,
    input: ReconcileLoanResponse,
  ): Promise<unknown>;
}
