import type { ActorContext } from "@durbash/shared";

export interface HumanReplyQueueItem {
  readonly id: string;
  readonly contactId: string;
  readonly contactName: string;
  readonly leadId: string;
  readonly campaignId: string;
  readonly campaignName: string;
  readonly category: "CUSTOMER_REQUEST" | "AI_HANDOFF" | "REPLY_FAILED";
  readonly reason: string;
  readonly reasonCode: string;
  readonly waitingSince: string;
  readonly dueAt: string | null;
  readonly overdue: boolean;
  readonly advisor: string;
  readonly reconciliationRequired: boolean;
  readonly processingBlocked: boolean;
}
export interface HumanReplyQueuePage {
  readonly items: readonly HumanReplyQueueItem[];
  readonly total: number;
  readonly limit: number;
  readonly offset: number;
  readonly hasMore: boolean;
  readonly asOf: string;
}
export interface HumanReplyQueueService {
  list(
    actor: ActorContext,
    query?: { limit?: number; offset?: number },
  ): Promise<HumanReplyQueuePage>;
}
