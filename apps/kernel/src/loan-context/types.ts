import type { LoanMessage, LoanWorkspaceData } from "@durbash/contracts";
import type { ActorContext, TenantScope } from "@durbash/shared";

import type { LoanToolDefinition } from "../loan-tools/contracts.js";
import type { LoanExtractionMetadata } from "../loan-documents/contracts.js";

export type LoanContact = LoanWorkspaceData["contacts"][number];
export type LoanLead = LoanWorkspaceData["applications"][number];
export type LoanCampaign = LoanWorkspaceData["campaigns"][number];
export type LoanAgent = LoanWorkspaceData["agents"][number];
export type LoanFunnel = LoanWorkspaceData["funnels"][number];

/** Server-owned admission, structurally shared with the WhatsApp handler. */
export interface LoanContextIdentity {
  readonly admissionId: string;
  readonly workspaceId: string;
  readonly contactId: string;
  readonly campaignId: string;
  readonly leadId: string;
  readonly agentId: string;
  readonly bindingVersion: string;
  readonly inboundMessageId: string;
  readonly admittedThroughPosition: string;
}

export interface LoanContextMessage extends LoanMessage {
  readonly position: string;
  readonly campaignId: string | null;
  readonly leadId: string | null;
}

/** Server-owned control state, projected separately from untrusted note text. */
export interface LoanConversationControl {
  readonly mode: "AI" | "ADVISOR";
  readonly latestTransition: {
    readonly kind: "HANDOFF_TO_ADVISOR" | "RETURN_TO_AI";
    readonly messageId: string;
    readonly position: string;
    readonly at: string;
  } | null;
}

export interface LoanConversationSummary {
  readonly version: number;
  readonly throughPosition: string;
  readonly segments: readonly {
    readonly scope: "CONTACT" | "LEAD";
    readonly campaignId: string | null;
    readonly leadId: string | null;
    readonly text: string;
    readonly evidenceMessageIds: readonly string[];
  }[];
}

export interface LoanContextAttachment {
  readonly id: string;
  readonly sourceMessageId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly status:
    "PENDING_DOWNLOAD" | "READY" | "FAILED" | "PENDING_ASSIGNMENT";
  readonly documentType: string | null;
  readonly checklistItem: string | null;
  readonly leadId: string | null;
  readonly campaignId: string | null;
  readonly extractionStatus:
    "NOT_ATTEMPTED" | "UNSUPPORTED" | "SUCCEEDED" | "FAILED";
  readonly extractedText?: string;
  readonly extraction?: LoanExtractionMetadata;
  readonly verified?: boolean;
}

export interface LoanContextSnapshot {
  readonly identity: LoanContextIdentity;
  readonly workspaceRevision: string;
  readonly sourceFingerprint: string;
  /** Relevant mutable sources, excluding unrelated workspace changes. */
  readonly dependencyFingerprint?: string;
  readonly contact: LoanContact;
  readonly lead: LoanLead;
  readonly campaign: LoanCampaign;
  readonly agent: LoanAgent;
  readonly funnel: LoanFunnel;
  readonly input: LoanContextMessage;
  readonly recentMessages: readonly LoanContextMessage[];
  readonly unsummarizedMessages: readonly LoanContextMessage[];
  readonly historyOverflow: boolean;
  readonly summary: LoanConversationSummary | null;
  readonly topicMismatch: boolean;
  /** Always supplied by the persisted runtime; absent in legacy fixtures. */
  readonly conversationControl?: LoanConversationControl;
  readonly attachments?: readonly LoanContextAttachment[];
  readonly availableDocuments?: readonly {
    readonly id: string;
    readonly name: string;
    readonly fileName: string;
    readonly mimeType: string;
    readonly byteSize: number;
    readonly sha256: string;
  }[];
  readonly crmFieldSources?: readonly {
    readonly entity: "CONTACT" | "LEAD";
    readonly field: string;
    readonly source: "CUSTOMER_MESSAGE" | "DOCUMENT_EXTRACTION";
    readonly evidenceMessageIds: readonly string[];
    readonly evidenceAttachmentIds: readonly string[];
    readonly verified: false;
  }[];
}

export interface LoanKnowledgeEvidence {
  readonly documentId: string;
  readonly versionId: string;
  readonly qaId: string;
  readonly title: string;
  readonly question: string;
  readonly answer: string;
  readonly evidence: readonly { readonly quote: string }[];
  readonly score: number;
}

export interface LoanContextKnowledgeResult {
  readonly status:
    "FOUND" | "EMPTY" | "DENIED" | "UNAVAILABLE" | "CONFLICT" | "SKIPPED";
  readonly matches: readonly LoanKnowledgeEvidence[];
  readonly sourceFingerprint: string;
  readonly reasonCode?: string;
}

export interface LoanContextKnowledgeProvider {
  search(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
  ): Promise<LoanContextKnowledgeResult>;
  fingerprint?(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
  ): Promise<string>;
  fingerprintInScope?(
    actor: ActorContext,
    snapshot: LoanContextSnapshot,
    scope: TenantScope,
  ): Promise<string>;
}

export interface LoanContextPackage {
  readonly version: 1;
  readonly buildId: string;
  readonly identity: LoanContextIdentity;
  readonly disposition:
    "READY" | "DEGRADED" | "NEEDS_CLARIFICATION" | "BLOCKED";
  readonly reasons: readonly string[];
  readonly sources: {
    readonly workspaceRevision: string;
    readonly sourceFingerprint: string;
    readonly dependencyFingerprint?: string;
    readonly summaryVersion: number | null;
    readonly summaryThroughPosition: string | null;
    readonly knowledgeFingerprint: string;
  };
  readonly llmRequest: {
    readonly messages: readonly {
      readonly role: "system" | "user";
      readonly content: string;
    }[];
    readonly availableTools: readonly LoanToolDefinition[];
    readonly responseFormat: Readonly<Record<string, unknown>>;
  };
  readonly trace: {
    readonly policyVersion: "loan-context-v1";
    readonly includedMessageIds: readonly string[];
    readonly excludedMessageIds: readonly string[];
    readonly knowledgeEvidenceIds: readonly string[];
    readonly crmFields: readonly string[];
    readonly estimatedInputTokens: number;
    readonly inputTokenLimit: number;
    readonly summaryCoverageComplete: boolean;
    /** Validated, uncovered inbound/outbound messages including currentInput. */
    readonly unsummarizedMessageCount?: number;
    /** Tools-enabled turns must refresh the cumulative summary at this threshold. */
    readonly summaryMaintenanceRequired?: boolean;
    readonly summaryEvidenceMessageIds?: readonly string[];
    readonly attachmentEvidenceIds?: readonly string[];
    readonly availableDocumentIds?: readonly string[];
    /** Same-lead READY files whose extracted text is usable as CRM evidence. */
    readonly crmAttachmentEvidenceIds?: readonly string[];
    readonly knowledgeStatus: LoanContextKnowledgeResult["status"];
  };
}

export interface LoanContextBuildOptions {
  readonly inputTokenLimit?: number;
  readonly knowledgeTokenLimit?: number;
  readonly enableTools?: boolean;
}
