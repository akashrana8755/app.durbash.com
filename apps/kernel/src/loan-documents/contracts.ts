import type { ActorContext } from "@durbash/shared";

export const MAX_LOAN_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export type LoanAttachmentStatus =
  "PENDING_DOWNLOAD" | "READY" | "FAILED" | "PENDING_ASSIGNMENT";
export type LoanExtractionStatus =
  | "QUEUED"
  | "PROCESSING"
  | "EXTRACTED"
  | "NEEDS_REVIEW"
  | "FAILED"
  | "UNSUPPORTED";
export type LoanDocumentType =
  | "salary_slip"
  | "bank_statement"
  | "identity_document"
  | "property_document"
  | "other";
export interface LoanDocumentFieldEvidence {
  readonly pageNumber: number;
  readonly excerpt: string;
}
/** Observations from an unverified document; never an approval or CRM mutation. */
export interface LoanStructuredDocumentField {
  readonly name: string;
  readonly valueType: "text" | "amount" | "date";
  /** Decimal strings avoid rounding money; dates stay literal if ambiguous. */
  readonly value: string;
  readonly rawValue: string;
  readonly currency: string | null;
  readonly period: string | null;
  readonly status: "EXTRACTED" | "AMBIGUOUS" | "CONFLICT";
  readonly confidence: null;
  readonly evidence: readonly LoanDocumentFieldEvidence[];
}
export interface LoanStructuredDocumentSection {
  readonly id: string;
  readonly documentType: LoanDocumentType;
  readonly status: "CLASSIFIED" | "NEEDS_REVIEW";
  readonly pageNumbers: readonly number[];
  readonly classificationEvidence: readonly LoanDocumentFieldEvidence[];
  readonly fields: readonly LoanStructuredDocumentField[];
  readonly missingFields: readonly string[];
  readonly warnings: readonly string[];
}
export interface LoanStructuredDocumentData {
  readonly schemaVersion: "loan-document-data-v1";
  readonly status: "CLASSIFIED" | "NEEDS_REVIEW";
  readonly sections: readonly LoanStructuredDocumentSection[];
  readonly warnings: readonly string[];
}
export interface LoanDocumentExtractionResult {
  readonly provider: string;
  readonly providerVersion: string;
  readonly pages: readonly {
    readonly pageNumber: number;
    readonly text: string;
    readonly confidence: number | null;
  }[];
  readonly fields: readonly {
    readonly label: string;
    readonly value: string;
    readonly pageNumber: number;
    readonly confidence: number | null;
  }[];
  readonly warnings: readonly string[];
  readonly needsReview?: boolean;
  /** Absent for historical extraction recipes until explicitly reprocessed. */
  readonly documentData?: LoanStructuredDocumentData;
}
export interface LoanDocumentExtractionEngine {
  readonly provider: string;
  /** Stable recipe/configuration identity, including the configured processor version. */
  readonly version: string;
  readonly documentDataSchemaVersion?: "loan-document-data-v1";
  /** Reuses hash-matched private transcription for recipe upgrades without new OCR. */
  structureExisting?(
    result: LoanDocumentExtractionResult,
  ): Promise<LoanDocumentExtractionResult>;
  extract(input: {
    bytes: Uint8Array;
    mimeType: string;
    fileName: string;
    sha256: string;
  }): Promise<LoanDocumentExtractionResult>;
}
export interface LoanExtractionMetadata extends LoanDocumentExtractionResult {
  readonly status: LoanExtractionStatus;
  readonly sha256: string;
  readonly attempts: number;
  readonly retryable: boolean;
  readonly errorCode: string | null;
  readonly preview: string;
  readonly completedAt: string | null;
}
export interface RetryLoanDocumentExtraction {
  readonly commandId: string;
  readonly expectedSha256?: string;
}
export interface LoanDocumentExtractionHttpService {
  retry(
    actor: ActorContext,
    attachmentId: string,
    input: RetryLoanDocumentExtraction,
  ): Promise<{ extraction: LoanExtractionMetadata }>;
}
export interface LoanAttachment {
  readonly id: string;
  readonly sourceMessageId: string;
  readonly fileName: string;
  readonly mimeType: string;
  readonly status: LoanAttachmentStatus;
  readonly documentType: string | null;
  readonly checklistItem: string | null;
  readonly leadId: string | null;
  readonly campaignId: string | null;
  readonly byteSize: number | null;
  readonly verified: boolean;
  readonly extractionStatus:
    "NOT_ATTEMPTED" | "UNSUPPORTED" | "SUCCEEDED" | "FAILED";
  readonly extractedText?: string;
  readonly extraction?: LoanExtractionMetadata;
}
export interface LoanMediaProvider {
  download(input: {
    accountId: string;
    sender: string;
    mediaId: string;
  }): Promise<Uint8Array>;
}
export interface LoanPrivateFileStore {
  put(
    workspaceId: string,
    attachmentId: string,
    bytes: Uint8Array,
  ): Promise<{ key: string; sha256: string; byteSize: number }>;
  read(workspaceId: string, key: string): Promise<Uint8Array>;
}
export interface LoanDocumentHttpService {
  listForContact(
    actor: ActorContext,
    contactId: string,
  ): Promise<LoanContactAttachments>;
  assignPending(
    actor: ActorContext,
    attachmentId: string,
    input: AssignPendingLoanAttachment,
  ): Promise<LoanAttachment>;
  listForLead(
    actor: ActorContext,
    leadId: string,
  ): Promise<readonly LoanAttachment[]>;
  download(
    actor: ActorContext,
    attachmentId: string,
  ): Promise<{ attachment: LoanAttachment; bytes: Uint8Array }>;
}
export interface LoanContactAttachments {
  readonly attachments: readonly LoanAttachment[];
  readonly activeBinding: {
    readonly leadId: string;
    readonly campaignId: string;
    readonly bindingVersion: string;
  } | null;
}
export interface AssignPendingLoanAttachment {
  readonly commandId: string;
  readonly expectedBindingVersion: string;
  readonly reason: string;
}
