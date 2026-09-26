import type {
  AppendLoanMessageResponse,
  LoanMessage,
  LoanMessagesPage,
  LoanMessagesQuery,
  LoanWorkspaceSnapshot,
  SaveLoanWorkspaceRequest,
} from "@durbash/contracts";
import type { ActorContext } from "@durbash/shared";

/** Authenticated application boundary for the loan agency workspace. */
export interface LoanWorkspaceHttpService {
  listMessages(
    actor: ActorContext,
    query: LoanMessagesQuery,
  ): Promise<LoanMessagesPage>;
  appendMessage(
    actor: ActorContext,
    message: LoanMessage,
  ): Promise<AppendLoanMessageResponse>;
  importWorkspace(
    actor: ActorContext,
    request: SaveLoanWorkspaceRequest,
  ): Promise<LoanWorkspaceSnapshot>;
  load(actor: ActorContext): Promise<LoanWorkspaceSnapshot>;
  save(
    actor: ActorContext,
    request: SaveLoanWorkspaceRequest,
  ): Promise<LoanWorkspaceSnapshot>;
}
