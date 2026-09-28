import { createHash } from "node:crypto";
import type { ActorContext } from "@durbash/shared";

export interface LoanOutboundResult {
  commandId: string;
  contactId: string;
  status: "SENDING" | "SENT" | "UNKNOWN" | "CANCELLED";
  messageId?: string;
  providerMessageId?: string;
  reason?: string;
}
export interface LaunchLoanCampaign {
  commandId: string;
  campaignId: string;
  templateId?: string;
}
export interface LoanCampaignLaunchResult {
  commandId: string;
  campaignId: string;
  status: "QUEUED" | "PROCESSING" | "COMPLETE" | "PARTIAL";
  total: number;
  completed: number;
  results: LoanOutboundResult[];
}
export interface SendAdvisorMessage {
  commandId: string;
  contactId: string;
  leadId: string;
  text: string;
  templateId?: string;
  libraryDocumentId?: string;
}
export interface SendLoanFollowUp {
  commandId: string;
  contactId: string;
  campaignId: string;
  leadId: string;
  bindingVersion: string;
  templateId: string;
  stage: string;
  stageEnteredAt: string;
  baselineInboundPosition: string;
  stepId?: string;
  followUpConfigHash?: string;
  sendingWindow?: { start: string; end: string; days: number[] };
}

export function loanFollowUpConfigHash(value: unknown): string {
  function ordered(input: unknown): unknown {
    if (Array.isArray(input)) return input.map(ordered);
    if (typeof input === "object" && input !== null)
      return Object.fromEntries(
        Object.entries(input)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([key, item]) => [key, ordered(item)]),
      );
    return input;
  }
  return createHash("sha256")
    .update(JSON.stringify(ordered(value)) ?? "null")
    .digest("hex");
}
export interface ReconcileLoanOutbound {
  commandId: string;
  reconciliationId: string;
  outcome: "CONFIRMED_SENT" | "CANCELLED";
  providerMessageId?: string;
  reason: string;
}
export interface LoanOutboundHttpService {
  launch(
    actor: ActorContext,
    input: LaunchLoanCampaign,
  ): Promise<LoanCampaignLaunchResult>;
  getLaunch(
    actor: ActorContext,
    commandId: string,
  ): Promise<LoanCampaignLaunchResult>;
  latestLaunch(
    actor: ActorContext,
    campaignId: string,
  ): Promise<{ launch: LoanCampaignLaunchResult | null }>;
  sendAdvisor(
    actor: ActorContext,
    input: SendAdvisorMessage,
  ): Promise<LoanOutboundResult>;
  get(actor: ActorContext, commandId: string): Promise<LoanOutboundResult>;
  reconcile(
    actor: ActorContext,
    input: ReconcileLoanOutbound,
  ): Promise<LoanOutboundResult>;
}
