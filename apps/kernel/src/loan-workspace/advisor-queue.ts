import type { ActorContext } from "@durbash/shared";

export type AdvisorQueueSort = "oldest" | "newest" | "intent";
export type AdvisorQueueSentiment =
  "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "UNCERTAIN";
export type AdvisorQueueSentimentFilter =
  AdvisorQueueSentiment | "all" | "UNASSESSED";
export type AdvisorIntentPriority = "HIGH" | "MEDIUM" | "LOW" | "UNASSESSED";
export interface AdvisorQueueQuery {
  readonly limit?: number;
  readonly offset?: number;
  readonly sort?: AdvisorQueueSort;
  readonly sentiment?: AdvisorQueueSentimentFilter;
}
export interface AdvisorQueueItem {
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly leadId: string;
  readonly campaignId: string;
  readonly campaignName: string;
  readonly stage: string;
  readonly readySince: string | null;
  readonly advisor: string;
  readonly intent: string | null;
  readonly intentConfidence: number | null;
  readonly intentPriority: AdvisorIntentPriority;
  readonly sentiment: AdvisorQueueSentiment | null;
  readonly sentimentConfidence: number | null;
  readonly analysisAt: string | null;
}
export interface AdvisorQueuePage {
  readonly items: readonly AdvisorQueueItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly asOf: string;
}
export interface AdvisorQueueService {
  list(
    actor: ActorContext,
    query?: AdvisorQueueQuery,
  ): Promise<AdvisorQueuePage>;
}

// Exact aliases deliberately avoid promoting negations such as “not interested”.
// Unknown or low-confidence labels remain visible without an invented priority.
export const ADVISOR_INTENT_ALIASES = {
  HIGH: [
    "wants_to_proceed",
    "want_to_proceed",
    "ready_to_proceed",
    "proceed",
    "proceed_with_application",
    "proceed_with_loan",
    "ready_to_apply",
    "apply_for_loan",
    "loan_application",
    "start_application",
    "request_application",
    "submit_application",
    "application_submission",
    "confirm_application",
    "confirm_proceed",
    "accept_offer",
    "loan_acceptance",
  ],
  MEDIUM: [
    "interested",
    "loan_interest",
    "loan_enquiry",
    "loan_inquiry",
    "home_loan_enquiry",
    "home_loan_inquiry",
    "rate_enquiry",
    "rate_inquiry",
    "eligibility_enquiry",
    "eligibility_inquiry",
    "request_information",
    "request_details",
    "compare_options",
    "considering_loan",
  ],
  LOW: [
    "not_interested",
    "no_interest",
    "decline",
    "declined",
    "decline_offer",
    "loan_declined",
    "not_ready",
    "defer_application",
    "opt_out",
    "optout",
    "unsubscribe",
  ],
} as const;
