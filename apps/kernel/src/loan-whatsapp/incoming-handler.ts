import type { LoanTelemetrySink } from "../loan-observability/contracts.js";
import { noopLoanTelemetry } from "../loan-observability/telemetry.js";
import {
  applicationFailure,
  type RequestId,
  type TraceId,
  type ActorContext,
} from "@durbash/shared";
import type { PostgresLoanWhatsappService } from "../composition/postgres-loan-whatsapp-service.js";
import type {
  LoanWhatsappAccountResolver,
  LoanWhatsappContextConsumer,
} from "./contracts.js";
import type { VerifiedWhatsappMessage } from "./webhook.js";

/** Only receives signature-verified messages. Durable admission commits before context work. */
export class LoanWhatsappIncomingHandler {
  constructor(
    private readonly service: PostgresLoanWhatsappService,
    private readonly context: LoanWhatsappContextConsumer,
    private readonly resolveAccount: LoanWhatsappAccountResolver,
    private readonly documents?: {
      processAdmission(actor: ActorContext, admissionId: string): Promise<void>;
    },
    private readonly telemetry: LoanTelemetrySink = noopLoanTelemetry,
  ) {}

  async receive(
    message: VerifiedWhatsappMessage,
    requestId: RequestId,
    traceId: TraceId,
  ) {
    const actor = await this.resolveAccount(
      message.accountId,
      requestId,
      traceId,
    );
    return this.telemetry.withCorrelation(
      {
        workspaceId: actor.workspaceId,
        traceId: actor.traceId,
        accountId: message.accountId,
        providerMessageId: message.providerMessageId,
      },
      () => this.receiveAdmitted(actor, message),
    );
  }

  private async receiveAdmitted(
    actor: ActorContext,
    message: VerifiedWhatsappMessage,
  ) {
    const admitted = await this.service.admit(actor, message);
    if (message.media !== undefined) {
      if (this.documents === undefined)
        throw applicationFailure({
          code: "LOAN_DOCUMENT_PROCESSOR_UNAVAILABLE",
          category: "DEPENDENCY",
          retryable: true,
          safeMessage:
            "The document message is saved; configure private document processing and retry",
        });
      await this.documents.processAdmission(actor, admitted.admissionId);
    }
    const identity = admitted.identity;
    if (
      !identity ||
      admitted.status === "SUPPRESSED" ||
      admitted.status === "COMPLETED"
    ) {
      if (admitted.status === "SUPPRESSED")
        this.telemetry.record({
          correlation: {
            workspaceId: actor.workspaceId,
            traceId: actor.traceId,
            accountId: message.accountId,
            providerMessageId: message.providerMessageId,
          },
          stage: "context",
          outcome: "suppressed",
          occurredAt: new Date().toISOString(),
          errorCode: `LOAN_ADMISSION_${admitted.reason ?? "SUPPRESSED"}`,
        });
      return {
        admissionId: admitted.admissionId,
        status: admitted.status,
        duplicate: admitted.duplicate,
        reason: admitted.reason,
      };
    }
    const token = await this.service.claim(actor, identity);
    if (!token) {
      const current = await this.service.readAdmission(
        actor,
        admitted.admissionId,
      );
      if (current?.status === "COMPLETED" || current?.status === "SUPPRESSED") {
        return {
          admissionId: admitted.admissionId,
          status: current.status,
          duplicate: true,
          reason: current.reason,
        };
      }
      // Acknowledge only terminal work. If a process died after claiming, a
      // provider retry during its lease must keep retrying until it can reclaim.
      throw applicationFailure({
        code: "LOAN_WHATSAPP_PROCESSING_BUSY",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage:
          "The inbound message is saved and processing; retry this event",
      });
    }
    try {
      const result = await this.telemetry.withCorrelation(
        {
          workspaceId: actor.workspaceId,
          traceId: actor.traceId,
          accountId: message.accountId,
          providerMessageId: message.providerMessageId,
          contactId: identity.contactId,
          campaignId: identity.campaignId,
          leadId: identity.leadId,
        },
        () => this.context.build(actor, identity),
      );
      const disposition =
        result && typeof result === "object" && "disposition" in result
          ? result.disposition
          : undefined;
      if (
        !["READY", "DEGRADED", "NEEDS_CLARIFICATION", "BLOCKED"].includes(
          String(disposition),
        )
      ) {
        throw new Error("The context consumer did not return a disposition");
      }
      const responseStatus =
        result && typeof result === "object" && "responseStatus" in result
          ? result.responseStatus
          : undefined;
      const suppress =
        responseStatus === undefined
          ? disposition === "BLOCKED" || disposition === "NEEDS_CLARIFICATION"
          : responseStatus === "SUPPRESSED";
      const completionReason =
        responseStatus === "SENT"
          ? "RESPONSE_SENT"
          : responseStatus === "UNKNOWN"
            ? "RESPONSE_DELIVERY_UNKNOWN"
            : suppress
              ? `CONTEXT_${String(disposition)}`
              : "CONTEXT_BUILT";
      const finished = await this.service.finish(
        actor,
        identity,
        token,
        suppress ? "SUPPRESSED" : "COMPLETED",
        completionReason,
      );
      return {
        admissionId: admitted.admissionId,
        status: finished
          ? suppress
            ? "SUPPRESSED"
            : "COMPLETED"
          : "SUPPRESSED",
        reason: finished ? completionReason : "STALE_BINDING",
        duplicate: admitted.duplicate,
      };
    } catch (error) {
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        error.code === "LOAN_CONTEXT_STALE_SCOPE"
      ) {
        await this.service.finish(
          actor,
          identity,
          token,
          "SUPPRESSED",
          "STALE_BINDING",
        );
        return {
          admissionId: admitted.admissionId,
          status: "SUPPRESSED",
          reason: "STALE_BINDING",
          duplicate: admitted.duplicate,
        };
      }
      await this.service.finish(
        actor,
        identity,
        token,
        "FAILED",
        "CONTEXT_BUILD_FAILED",
      );
      if (
        error &&
        typeof error === "object" &&
        "code" in error &&
        typeof error.code === "string" &&
        error.code.startsWith("LOAN_PROVIDER_")
      )
        throw error;
      throw applicationFailure({
        code: "LOAN_WHATSAPP_CONTEXT_FAILED",
        category: "DEPENDENCY",
        retryable: true,
        safeMessage:
          "The inbound message was saved; context processing can be retried",
      });
    }
  }
}
