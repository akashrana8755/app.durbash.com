import type { ActorContext, TenantScope } from "@durbash/shared";
import type { LoanWorkspaceData } from "@durbash/contracts";

export const MAX_LIBRARY_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_LIBRARY_BASE64_LENGTH =
  Math.ceil(MAX_LIBRARY_FILE_BYTES / 3) * 4;
export type LibraryMimeType =
  "application/pdf" | "image/png" | "image/jpeg" | "text/plain";
type CatalogDocument = LoanWorkspaceData["documents"][number];
export interface LibraryFile extends CatalogDocument {
  readonly fileName: string;
  readonly mimeType: LibraryMimeType;
  readonly byteSize: number;
  readonly sha256: string;
  readonly approvedForCustomerSharing: boolean;
  readonly createdAt: string;
  readonly downloadPath: string;
}
export interface LoanLibraryContextDocument {
  readonly id: string;
  readonly name: string;
  readonly fileName: string;
  readonly mimeType: LibraryMimeType;
  readonly byteSize: number;
  readonly sha256: string;
}
export interface UploadLibraryDocument {
  readonly commandId: string;
  readonly documentId?: string;
  readonly name: string;
  readonly product: CatalogDocument["product"];
  readonly purpose: CatalogDocument["purpose"];
  readonly fileName: string;
  readonly mimeType: LibraryMimeType;
  readonly contentBase64: string;
}
export interface LibrarySendSelection {
  readonly libraryDocumentId: string;
  readonly campaignId: string;
  readonly ai: boolean;
}
export interface LoanLibraryHttpService {
  list(actor: ActorContext): Promise<{ documents: LibraryFile[] }>;
  upload(
    actor: ActorContext,
    input: UploadLibraryDocument,
  ): Promise<{ document: LibraryFile }>;
  approve(
    actor: ActorContext,
    documentId: string,
    input: { approvedForCustomerSharing: boolean; expectedSha256: string },
  ): Promise<{ document: LibraryFile }>;
  download(
    actor: ActorContext,
    documentId: string,
  ): Promise<{ document: LibraryFile; bytes: Uint8Array }>;
}
export interface LoanLibrarySendService {
  loadForSendInScope(
    actor: ActorContext,
    scope: TenantScope,
    input: LibrarySendSelection,
  ): Promise<{ document: LibraryFile; bytes: Uint8Array }>;
}
