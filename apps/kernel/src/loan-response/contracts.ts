import type { ActorContext } from "@durbash/shared";
import type { LoanMessageTemplate } from "@durbash/contracts";
import type {
  LoanContextIdentity,
  LoanContextPackage,
} from "../loan-context/types.js";
import type {
  LoanToolResult,
  LoanTurnOutput,
  LoanDocumentSendPlan,
  LoanCustomerDocumentRead,
} from "../loan-tools/contracts.js";

export interface LoanResponseContext {
  build(
    actor: ActorContext,
    identity: LoanContextIdentity,
  ): Promise<LoanContextPackage>;
}
export interface LoanResponseModel {
  /** No side effects: output is independently validated and durably saved before execution. */
  generate(
    context: LoanContextPackage,
    continuation?: LoanResponseContinuation,
  ): Promise<unknown>;
}
export interface LoanToolExecutionResult {
  readonly results: readonly LoanToolResult[];
  readonly workspaceRevision: string;
  /** Snapshot of this contact's dependencies after the committed tool batch. */
  readonly dependencyFingerprint?: string;
  readonly summaryVersion: number | null;
  readonly suppressReply: boolean;
  /** Server-created control note; never supplied by the model. */
  readonly handoffMessageId?: string;
  readonly documentToSend?: LoanDocumentSendPlan;
  readonly documentReads?: readonly LoanCustomerDocumentRead[];
}
export interface LoanResponseContinuation {
  /** The only permitted continuation. Runtime never schedules a third round. */
  readonly round: 2;
  readonly previousOutput: LoanTurnOutput;
  readonly toolResult: LoanToolExecutionResult;
}
export interface LoanResponseTools {
  execute(
    actor: ActorContext,
    context: LoanContextPackage,
    output: LoanTurnOutput,
    executionId: string,
    leaseToken: string,
    options?: { readonly turnId: string; readonly round: 2 },
  ): Promise<LoanToolExecutionResult>;
}
export interface LoanResponseSender {
  /** Reserve provider capacity before the database commits a send-start boundary. */
  beforeDispatch?(input: {
    accountId: string;
    kind: "REPLY" | "LAUNCH" | "FOLLOW_UP" | "ADVISOR";
    document?: boolean;
  }): Promise<void>;
  /** Provider templates are resolved against the provider's approved definition. */
  sendTemplate?(input: {
    accountId: string;
    recipient: string;
    template: LoanMessageTemplate;
    variables: Record<string, string>;
  }): Promise<{ providerMessageId: string }>;
  /** Any error is conservatively ambiguous unless delivery is externally reconciled. */
  sendText(input: {
    accountId: string;
    recipient: string;
    text: string;
  }): Promise<{ providerMessageId: string }>;
  /** Optional private document transport; errors have the same UNKNOWN semantics. */
  sendDocument?(input: {
    accountId: string;
    recipient: string;
    caption: string;
    fileName: string;
    mimeType: string;
    bytes: Uint8Array;
  }): Promise<{ providerMessageId: string }>;
}
export interface LoanResponseResult {
  readonly disposition: LoanContextPackage["disposition"];
  readonly responseStatus: "SENT" | "SUPPRESSED" | "UNKNOWN";
  readonly turnId: string;
  readonly reason: string | null;
}
