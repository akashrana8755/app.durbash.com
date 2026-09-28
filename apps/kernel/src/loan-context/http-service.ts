import type { ActorContext } from "@durbash/shared";
import type { LoanContextPackage, LoanConversationSummary } from "./types.js";
import type { CampaignKnowledgeLinks } from "./campaign-knowledge-links.js";

export interface SaveLoanContextSummary {
  readonly contactId: string;
  readonly expectedVersion: number;
  readonly throughPosition: string;
  readonly segments: LoanConversationSummary["segments"];
}

export interface LoanContextHttpService {
  getCampaignKnowledgeLinks(
    actor: ActorContext,
    campaignId: string,
  ): Promise<CampaignKnowledgeLinks>;
  buildAdmission(
    actor: ActorContext,
    admissionId: string,
  ): Promise<LoanContextPackage>;
  getTrace(actor: ActorContext, buildId: string): Promise<unknown>;
  saveSummary(
    actor: ActorContext,
    input: SaveLoanContextSummary,
  ): Promise<LoanConversationSummary>;
  linkDocument(
    actor: ActorContext,
    input: { loanDocumentId: string; knowledgeDocumentId: string },
  ): Promise<void>;
  assignAgentCollections(
    actor: ActorContext,
    input: { agentId: string; collectionIds: readonly string[] },
  ): Promise<void>;
}
