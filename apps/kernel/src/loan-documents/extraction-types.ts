import { createHash } from "node:crypto";
import {
  MAX_LOAN_ATTACHMENT_BYTES,
  type LoanDocumentExtractionEngine,
  type LoanDocumentExtractionResult,
} from "./contracts.js";
import { validateLoanAttachmentBytes } from "./private-file-store.js";

export type { LoanDocumentExtractionResult } from "./contracts.js";
export type LoanDocumentExtractionInput = Parameters<
  LoanDocumentExtractionEngine["extract"]
>[0];
export type LoanDocumentExtractor = LoanDocumentExtractionEngine;

export const LOAN_EXTRACTION_LIMITS = Object.freeze({
  pages: 50,
  cloudPages: 15,
  fields: 100,
  characters: 100_000,
  resultBytes: 240_000,
  responseBytes: 1024 * 1024,
});

export type LoanDocumentExtractionErrorCode =
  | "EXTRACTION_INPUT_INVALID"
  | "EXTRACTION_SIZE_LIMIT"
  | "EXTRACTION_HASH_MISMATCH"
  | "EXTRACTION_PDF_ENCRYPTED"
  | "EXTRACTION_PDF_INVALID"
  | "EXTRACTION_PAGE_LIMIT"
  | "EXTRACTION_TEXT_LIMIT"
  | "EXTRACTION_FIELD_LIMIT"
  | "EXTRACTION_EMPTY"
  | "EXTRACTION_OCR_REQUIRED"
  | "EXTRACTION_PROVIDER_NOT_CONFIGURED"
  | "EXTRACTION_PROVIDER_AUTH"
  | "EXTRACTION_PROVIDER_REJECTED"
  | "EXTRACTION_RATE_LIMITED"
  | "EXTRACTION_PROVIDER_UNAVAILABLE"
  | "EXTRACTION_TIMEOUT"
  | "EXTRACTION_INVALID_RESPONSE"
  | "EXTRACTION_REFUSED"
  | "EXTRACTION_INCOMPLETE";

/** No provider response, source text, credentials, or nested error is retained. */
export class LoanDocumentExtractionError extends Error {
  constructor(
    readonly code: LoanDocumentExtractionErrorCode,
    readonly retryable = false,
    readonly needsReview = !retryable,
  ) {
    super(code);
    this.name = "LoanDocumentExtractionError";
  }
}

export function validateExtractionInput(
  input: LoanDocumentExtractionInput,
): void {
  if (
    !(input.bytes instanceof Uint8Array) ||
    input.bytes.byteLength < 1 ||
    input.bytes.byteLength > MAX_LOAN_ATTACHMENT_BYTES
  )
    throw new LoanDocumentExtractionError("EXTRACTION_SIZE_LIMIT");
  if (
    !/^[a-f0-9]{64}$/iu.test(input.sha256) ||
    createHash("sha256").update(input.bytes).digest("hex") !==
      input.sha256.toLowerCase()
  )
    throw new LoanDocumentExtractionError("EXTRACTION_HASH_MISMATCH");
  if (
    typeof input.fileName !== "string" ||
    !input.fileName.trim() ||
    input.fileName.length > 512 ||
    /[\0\r\n]/u.test(input.fileName)
  )
    throw new LoanDocumentExtractionError("EXTRACTION_INPUT_INVALID");
  try {
    validateLoanAttachmentBytes(input.bytes, input.mimeType);
  } catch {
    throw new LoanDocumentExtractionError(
      input.mimeType === "application/pdf"
        ? "EXTRACTION_PDF_INVALID"
        : "EXTRACTION_INPUT_INVALID",
    );
  }
}

export function boundExtractionResult(
  result: LoanDocumentExtractionResult,
): LoanDocumentExtractionResult {
  if (result.pages.length > LOAN_EXTRACTION_LIMITS.pages)
    throw new LoanDocumentExtractionError("EXTRACTION_PAGE_LIMIT");
  if (result.fields.length > LOAN_EXTRACTION_LIMITS.fields)
    throw new LoanDocumentExtractionError("EXTRACTION_FIELD_LIMIT");
  if (
    result.pages.reduce((n, p) => n + p.text.length, 0) >
      LOAN_EXTRACTION_LIMITS.characters ||
    Buffer.byteLength(JSON.stringify(result)) >
      LOAN_EXTRACTION_LIMITS.resultBytes
  )
    throw new LoanDocumentExtractionError("EXTRACTION_TEXT_LIMIT");
  if (!result.pages.some((p) => p.text.trim().length > 0))
    throw new LoanDocumentExtractionError("EXTRACTION_EMPTY");
  return result;
}
