export type LoanMessagingMetricsPeriod = "today" | "7d" | "30d";
export type LoanMessagingMetricsChannel = "whatsapp-cloud" | "whap";

export interface LoanMessagingMetricsQuery {
  period?: LoanMessagingMetricsPeriod;
  campaignId?: string;
  channel?: LoanMessagingMetricsChannel;
}

/** Aggregated operational data; never contains message text or customer identities. */
export interface LoanMessagingMetrics {
  period: LoanMessagingMetricsPeriod;
  campaignId: string | null;
  channel: LoanMessagingMetricsChannel;
  simulated: boolean;
  timeZone: "Asia/Kolkata";
  from: string;
  to: string;
  generatedAt: string;
  totals: {
    sent: number;
    received: number;
    /** Distinct attributed leads sent a message during the selected period. */
    leadsReached: number;
    /** Reached leads that responded after their first send within the period. */
    leadsReplied: number;
    /** Percentage of leadsReached, or null when the cohort is empty. */
    replyRate: number | null;
    /** Read confirmation also establishes delivery. Null when receipts are unavailable. */
    delivered: number | null;
    deliveryRate: number | null;
    failed: number | null;
    /** Sent messages with at least one correlated provider receipt. */
    receiptsObserved: number;
  };
  breakdown: {
    opening: number;
    followUp: number;
    aiReply: number;
    advisorReply: number;
  };
  trend: { date: string; sent: number; received: number }[];
  /** Current status for this campaign/channel/access scope, independent of period. */
  queue: {
    waiting: number;
    processing: number;
    failed: number;
    uncertain: number;
  };
}
