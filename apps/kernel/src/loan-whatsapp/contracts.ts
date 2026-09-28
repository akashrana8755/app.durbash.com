import type { ActorContext, RequestId, TraceId } from "@durbash/shared";

/** Only produced after a signed message has committed to the tenant transcript. */
export interface LoanWhatsappAdmittedIdentity {
  readonly admissionId: string;
  readonly workspaceId: string;
  readonly contactId: string;
  readonly campaignId: string;
  /** Existing loan.applications.id, explicitly selected from campaign membership. */
  readonly leadId: string;
  readonly agentId: string;
  readonly bindingVersion: string;
  readonly inboundMessageId: string;
  readonly admittedThroughPosition: string;
}
export interface LoanWhatsappContextConsumer {
  /** Consumer persists its own result, deduplicated by admissionId. No send implied. */
  build(
    actor: ActorContext,
    identity: LoanWhatsappAdmittedIdentity,
  ): Promise<unknown>;
}
export type LoanWhatsappAccountResolver = (
  accountId: string,
  requestId: RequestId,
  traceId: TraceId,
) => Promise<ActorContext>;
export interface ActivateLoanWhatsappBinding {
  readonly activationId: string;
  readonly contactId: string;
  readonly campaignId: string;
  readonly leadId: string;
  readonly expectedBindingVersion: string;
}
export interface DeactivateLoanWhatsappBinding {
  readonly activationId: string;
  readonly contactId: string;
  readonly expectedBindingVersion: string;
}
export interface LoanWhatsappBinding {
  readonly contactId: string;
  readonly campaignId: string;
  readonly leadId: string;
  readonly agentId: string;
  readonly bindingVersion: string;
  readonly active: boolean;
}
export type LoanWhatsappAdmissionStatus =
  "ADMITTED" | "PROCESSING" | "COMPLETED" | "FAILED" | "SUPPRESSED";
export interface LoanWhatsappAdmission {
  readonly admissionId: string;
  readonly inboundMessageId: string;
  readonly admittedThroughPosition: string;
  readonly status: LoanWhatsappAdmissionStatus;
  readonly reason: string | null;
  readonly duplicate: boolean;
  readonly identity: LoanWhatsappAdmittedIdentity | null;
  readonly topicMismatch: boolean;
}
