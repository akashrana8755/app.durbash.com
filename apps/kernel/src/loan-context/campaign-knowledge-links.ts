export type CampaignKnowledgeDocumentStatus =
  | "READY"
  | "UNLINKED"
  | "NOT_REFERENCE"
  | "PRODUCT_MISMATCH"
  | "AGENT_NOT_ALLOWED"
  | "COLLECTION_INACTIVE"
  | "NOT_PUBLISHED"
  | "SOURCE_UNAVAILABLE";

export interface CampaignKnowledgeLinks {
  readonly campaignId: string;
  readonly agentId: string;
  readonly assignedDocumentCount: number;
  readonly linkedDocumentCount: number;
  readonly readyDocumentCount: number;
  readonly collections: readonly {
    readonly id: string;
    readonly name: string;
    readonly status: "READY" | "PARTIAL" | "UNAVAILABLE";
    readonly agentAllowed: boolean;
    readonly documentCount: number;
    readonly readyDocumentCount: number;
  }[];
  readonly documents: readonly {
    readonly loanDocumentId: string;
    readonly name: string;
    readonly knowledgeDocumentId: string | null;
    readonly collectionId: string | null;
    readonly status: CampaignKnowledgeDocumentStatus;
  }[];
}
