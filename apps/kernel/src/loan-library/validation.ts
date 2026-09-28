import { createHash } from "node:crypto";
import { Value } from "@sinclair/typebox/value";
import { LoanWorkspaceDataSchema } from "@durbash/contracts";
import { applicationFailure } from "@durbash/shared";
import { validateLoanAttachmentBytes } from "../loan-documents/private-file-store.js";
import {
  MAX_LIBRARY_BASE64_LENGTH,
  MAX_LIBRARY_FILE_BYTES,
  type UploadLibraryDocument,
  type LibraryMimeType,
} from "./contracts.js";

export function libraryFailure(
  code: string,
  category:
    "VALIDATION" | "AUTHORIZATION" | "NOT_FOUND" | "CONFLICT" = "VALIDATION",
) {
  const messages: Record<string, string> = {
    FILE_ALREADY_STORED:
      "This library document already has a file. Create a new library record for a different version.",
    NOT_FOUND: "This library document is not available.",
    FORBIDDEN: "This workspace session cannot access the library document.",
    NOT_APPROVED:
      "Approve this customer handout for sharing before sending it.",
    CAMPAIGN_NOT_ALLOWED:
      "This library document is not assigned to the active campaign.",
    INVALID_FILE:
      "Choose a valid PDF, PNG, JPEG or UTF-8 text file up to 10 MiB.",
    COMMAND_CONFLICT:
      "This upload request was already used with different content.",
    FILE_CHANGED:
      "The library file changed. Reload it before approving or sending.",
  };
  return applicationFailure({
    code: `LOAN_LIBRARY_${code}`,
    category,
    retryable: false,
    safeMessage:
      messages[code] ?? "The library document request could not be completed.",
  });
}
export function validateLibraryBytes(
  bytes: Uint8Array,
  mimeType: LibraryMimeType,
  fileName: string,
  expectedSha256?: string,
) {
  const extensions: Record<LibraryMimeType, RegExp> = {
    "application/pdf": /\.pdf$/iu,
    "image/png": /\.png$/iu,
    "image/jpeg": /\.jpe?g$/iu,
    "text/plain": /\.txt$/iu,
  };
  if (
    !(bytes instanceof Uint8Array) ||
    bytes.length < 1 ||
    bytes.length > MAX_LIBRARY_FILE_BYTES ||
    !extensions[mimeType]?.test(fileName) ||
    fileName.length > 180 ||
    /[/\\]/u.test(fileName) ||
    hasControlCharacters(fileName, false)
  )
    throw libraryFailure("INVALID_FILE");
  try {
    if (mimeType === "text/plain") {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!text.trim() || hasControlCharacters(text, true))
        throw new Error("Invalid text");
    } else validateLoanAttachmentBytes(bytes, mimeType);
  } catch {
    throw libraryFailure("INVALID_FILE");
  }
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (expectedSha256 !== undefined && sha256 !== expectedSha256)
    throw libraryFailure("FILE_CHANGED", "CONFLICT");
  return sha256;
}
function hasControlCharacters(
  text: string,
  allowTextWhitespace: boolean,
): boolean {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (
      code === 127 ||
      (code < 32 && !(allowTextWhitespace && [9, 10, 13].includes(code)))
    )
      return true;
  }
  return false;
}
export function decodeLibraryUpload(input: UploadLibraryDocument) {
  if (
    typeof input.name !== "string" ||
    typeof input.fileName !== "string" ||
    !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
      input.commandId,
    ) ||
    typeof input.contentBase64 !== "string" ||
    input.contentBase64.length > MAX_LIBRARY_BASE64_LENGTH ||
    !input.contentBase64.length
  )
    throw libraryFailure("INVALID_FILE");
  const bytes = Buffer.from(input.contentBase64, "base64");
  if (bytes.toString("base64") !== input.contentBase64)
    throw libraryFailure("INVALID_FILE");
  const sha256 = validateLibraryBytes(bytes, input.mimeType, input.fileName);
  const document = {
    id: input.documentId ?? input.commandId,
    name: input.name.trim(),
    product: input.product,
    purpose: input.purpose,
    size:
      bytes.length < 1024 * 1024
        ? `${Math.max(1, Math.round(bytes.length / 1024))} KB`
        : `${(bytes.length / (1024 * 1024)).toFixed(1)} MB`,
    updatedAt: new Date().toISOString(),
  };
  if (
    !Value.Check(LoanWorkspaceDataSchema.properties.documents.items, document)
  )
    throw libraryFailure("INPUT_INVALID");
  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        ...document,
        updatedAt: undefined,
        fileName: input.fileName,
        mimeType: input.mimeType,
        sha256,
      }),
    )
    .digest("hex");
  return { bytes, sha256, document, fingerprint };
}
