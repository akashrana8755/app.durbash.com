import type { LoanStructuredDocumentSection } from "../loan-documents/contracts.js";

/** Model proposals have no tenant, contact, campaign or lead selectors. */
export interface LoanToolArguments {
  readonly get_customer_document_fields: {
    readonly attachmentId: string | null;
    readonly documentType:
      | "salary_slip"
      | "bank_statement"
      | "identity_document"
      | "property_document"
      | "other"
      | null;
    readonly fieldKeys: readonly string[];
  };
  readonly search_customer_documents: {
    readonly attachmentId: string | null;
    readonly query: string;
  };
  readonly send_document: {
    readonly libraryDocumentId: string;
    readonly caption: string;
  };
  readonly update_contact_details: {
    readonly fields: {
      readonly name?: string;
      readonly email?: string;
      readonly city?: string;
      readonly state?: string;
      readonly language?: string;
      readonly occupation?: string;
      readonly employer?: string;
    };
  };
  readonly update_lead_details: {
    readonly fields: {
      readonly amount?: number;
      readonly purpose?: string;
      readonly tenureMonths?: number;
      readonly monthlyIncome?: number;
      readonly existingEmi?: number;
      readonly employmentMonths?: number;
      readonly creditScore?: number;
      readonly propertyLocation?: string;
      readonly propertyValue?: number;
      readonly downPayment?: number;
      readonly businessType?: string;
      readonly yearsInBusiness?: number;
      readonly annualTurnover?: number;
      readonly vehicleType?: string;
      readonly vehiclePrice?: number;
      readonly vehicleCondition?: "New" | "Used";
      readonly institution?: string;
      readonly course?: string;
      readonly studyCountry?: string;
      readonly estimatedFees?: number;
      readonly propertyType?: string;
      readonly outstandingLoan?: number;
    };
  };
  readonly change_funnel_stage: {
    readonly stage:
      | "New enquiry"
      | "Interested"
      | "Documents pending"
      | "Application submitted"
      | "Under review";
    readonly reason: string;
  };
  readonly set_next_action: {
    readonly description: string;
    readonly dueAt: string | null;
  };
  readonly classify_lead_document: {
    readonly attachmentId: string;
    readonly documentType: string;
    readonly checklistItem: string | null;
  };
  readonly save_conversation_summary: {
    readonly throughPosition: string;
    readonly segments: readonly {
      readonly scope: "CONTACT" | "LEAD";
      readonly text: string;
      readonly evidenceMessageIds: readonly string[];
    }[];
  };
  readonly handoff_to_advisor: { readonly reason: string };
  readonly record_contact_opt_out: { readonly reason: string };
  readonly close_lead: {
    readonly outcome: "Withdrawn" | "Not interested";
    readonly reason: string;
  };
}

export type LoanToolName = keyof LoanToolArguments;

export type LoanToolAction = {
  readonly [Name in LoanToolName]: {
    readonly id: string;
    readonly tool: Name;
    readonly arguments: LoanToolArguments[Name];
    readonly evidenceMessageIds: readonly string[];
    readonly evidenceAttachmentIds: readonly string[];
  };
}[LoanToolName];

export interface LoanTurnOutput {
  readonly intent: {
    readonly primary: string;
    readonly secondary: readonly string[];
    readonly confidence: number;
    readonly evidenceMessageIds: readonly string[];
  };
  readonly sentiment: {
    readonly label: "POSITIVE" | "NEUTRAL" | "NEGATIVE" | "UNCERTAIN";
    readonly confidence: number;
    readonly evidenceMessageIds: readonly string[];
  };
  readonly replyDraft: {
    readonly text: string;
    readonly language: string;
    readonly evidenceRefs: readonly string[];
  };
  readonly proposedActions: readonly LoanToolAction[];
}

export interface LoanToolResult {
  readonly actionId: string;
  readonly tool: LoanToolName;
  readonly status: "APPLIED" | "REJECTED";
  readonly code: string;
  readonly changedFields?: readonly string[];
}

export interface LoanToolExecutionResult {
  /** Relevant state after this atomic batch, used to validate continuation and dispatch. */
  readonly dependencyFingerprint?: string;
  readonly results: readonly LoanToolResult[];
  readonly workspaceRevision: string;
  readonly summaryVersion: number | null;
  readonly suppressReply: boolean;
  /** Server-created control note; permits only this turn's handoff receipt. */
  readonly handoffMessageId?: string;
  /** Approved immutable file, queued for the turn's single outbound delivery. */
  readonly documentToSend?: LoanDocumentSendPlan;
  readonly documentReads?: readonly LoanCustomerDocumentRead[];
}

export interface LoanDocumentSendPlan {
  readonly libraryDocumentId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly byteSize: number;
  readonly sha256: string;
  readonly caption: string;
}

export interface LoanToolDefinition {
  readonly name: LoanToolName;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
}

/** Private observations, scoped by the server; no authenticity/verification claim. */
export interface LoanCustomerDocumentRead {
  readonly actionId: string;
  readonly tool: "get_customer_document_fields" | "search_customer_documents";
  readonly status: "FOUND" | "EMPTY";
  readonly truncated: boolean;
  readonly documents: readonly {
    readonly attachmentId: string;
    readonly sourceSha256: string;
    readonly documentType: string | null;
    readonly verificationStatus: "UNVERIFIED";
    readonly extractionStatus: "EXTRACTED" | "NEEDS_REVIEW";
    readonly sections?: readonly LoanStructuredDocumentSection[];
    readonly snippets?: readonly {
      readonly pageNumber: number;
      readonly excerpt: string;
    }[];
  }[];
}
export function isCustomerDocumentRead(
  tool: LoanToolName,
): tool is LoanCustomerDocumentRead["tool"] {
  return (
    tool === "get_customer_document_fields" ||
    tool === "search_customer_documents"
  );
}
