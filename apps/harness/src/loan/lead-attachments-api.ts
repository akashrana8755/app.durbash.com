import { endpointUrl } from "../api";

export type ExtractionStatus =
  | "QUEUED"
  | "PROCESSING"
  | "EXTRACTED"
  | "NEEDS_REVIEW"
  | "FAILED"
  | "UNSUPPORTED";
export interface ExtractionPage {
  pageNumber: number;
  text: string;
  confidence: number | null;
}
export interface ExtractionField {
  label: string;
  value: string;
  pageNumber: number;
  confidence: number | null;
}
export interface ExtractionMetadata {
  status: ExtractionStatus;
  provider: string;
  providerVersion: string;
  sha256: string;
  attempts: number;
  retryable: boolean;
  errorCode: string | null;
  warnings: string[];
  pages: ExtractionPage[];
  fields: ExtractionField[];
  preview: string;
  completedAt: string | null;
}
export interface Attachment {
  id: string;
  fileName: string;
  mimeType: string;
  status: "PENDING_DOWNLOAD" | "READY" | "FAILED" | "PENDING_ASSIGNMENT";
  leadId: string | null;
  documentType: string | null;
  checklistItem: string | null;
  byteSize: number | null;
  verified: boolean;
  extractionStatus?: "NOT_ATTEMPTED" | "UNSUPPORTED" | "SUCCEEDED" | "FAILED";
  extraction?: ExtractionMetadata;
}
export interface ContactAttachments {
  attachments: Attachment[];
  activeBinding: {
    leadId: string;
    campaignId: string;
    bindingVersion: string;
  } | null;
}
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableText = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const validConfidence = (value: unknown): value is number | null =>
  value === null ||
  (typeof value === "number" &&
    Number.isFinite(value) &&
    value >= 0 &&
    value <= 1);
const validPage = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
const invalidResponse = () =>
  new Error(
    "The server returned invalid document details. Refresh files before using extraction results.",
  );

export function parseExtractionMetadata(value: unknown): ExtractionMetadata {
  if (
    !record(value) ||
    ![
      "QUEUED",
      "PROCESSING",
      "EXTRACTED",
      "NEEDS_REVIEW",
      "FAILED",
      "UNSUPPORTED",
    ].includes(String(value.status)) ||
    !["provider", "providerVersion", "sha256", "preview"].every(
      (key) => typeof value[key] === "string",
    ) ||
    !/^[a-f0-9]{64}$/i.test(value.sha256 as string) ||
    typeof value.attempts !== "number" ||
    !Number.isSafeInteger(value.attempts) ||
    value.attempts < 0 ||
    typeof value.retryable !== "boolean" ||
    !nullableText(value.errorCode) ||
    !nullableText(value.completedAt) ||
    !Array.isArray(value.warnings) ||
    !value.warnings.every((warning) => typeof warning === "string") ||
    !Array.isArray(value.pages) ||
    !value.pages.every(
      (page) =>
        record(page) &&
        validPage(page.pageNumber) &&
        typeof page.text === "string" &&
        validConfidence(page.confidence),
    ) ||
    !Array.isArray(value.fields) ||
    !value.fields.every(
      (field) =>
        record(field) &&
        validPage(field.pageNumber) &&
        typeof field.label === "string" &&
        typeof field.value === "string" &&
        validConfidence(field.confidence),
    )
  )
    throw invalidResponse();
  return value as unknown as ExtractionMetadata;
}

export function parseContactAttachments(value: unknown): ContactAttachments {
  if (!record(value) || !Array.isArray(value.attachments))
    throw invalidResponse();
  for (const file of value.attachments) {
    if (
      !record(file) ||
      !["id", "fileName", "mimeType"].every(
        (key) => typeof file[key] === "string",
      ) ||
      !["PENDING_DOWNLOAD", "READY", "FAILED", "PENDING_ASSIGNMENT"].includes(
        String(file.status),
      ) ||
      !nullableText(file.leadId) ||
      !nullableText(file.documentType) ||
      !nullableText(file.checklistItem) ||
      !(
        file.byteSize === null ||
        (typeof file.byteSize === "number" &&
          Number.isSafeInteger(file.byteSize) &&
          file.byteSize >= 0)
      ) ||
      typeof file.verified !== "boolean"
    )
      throw invalidResponse();
    if (file.extraction !== undefined) parseExtractionMetadata(file.extraction);
  }
  if (
    value.activeBinding !== null &&
    (!record(value.activeBinding) ||
      !["leadId", "campaignId", "bindingVersion"].every(
        (key) =>
          typeof (value.activeBinding as Record<string, unknown>)[key] ===
          "string",
      ))
  )
    throw invalidResponse();
  return value as unknown as ContactAttachments;
}

export async function documentRequest(
  path: string,
  token: string,
  options: RequestInit = {},
): Promise<Response> {
  if (!token)
    throw new Error("Reconnect your workspace to view customer files.");
  let response: Response;
  try {
    response = await fetch(endpointUrl(`/api/v1/loan-documents${path}`), {
      ...options,
      cache: "no-store",
      credentials: "omit",
      headers: { Authorization: `Bearer ${token}`, ...options.headers },
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    // Do not retain provider response text or transport details in UI errors.
    // eslint-disable-next-line preserve-caught-error
    throw new Error(
      "Cannot reach document storage. Your request has not been confirmed; refresh files before retrying.",
    );
  }
  if (response.ok) return response;
  if (response.status === 401)
    throw new Error("Your session expired. Reconnect your workspace.");
  if (response.status === 403)
    throw new Error(
      "You do not have permission to access or change this file.",
    );
  if (response.status === 404)
    throw new Error(
      "This file or document feature is not available on this server.",
    );
  if (response.status === 409)
    throw new Error(
      "This file or extraction changed. Refresh files before trying again.",
    );
  if (response.status === 503)
    throw new Error(
      "Document extraction is unavailable. Ask an administrator to check the extraction worker and provider settings.",
    );
  throw new Error(
    "The document request failed. Refresh files before trying again.",
  );
}

export async function loadContactAttachments(
  token: string,
  contactId: string,
  signal: AbortSignal,
): Promise<ContactAttachments> {
  const response = await documentRequest(
    `/contacts/${encodeURIComponent(contactId)}`,
    token,
    { signal },
  );
  return parseContactAttachments(await response.json());
}

export function filesForLead(
  data: ContactAttachments,
  leadId?: string,
): Attachment[] {
  return data.attachments.filter(
    (file) => file.leadId === leadId || file.leadId === null,
  );
}
export function hasPendingExtraction(
  data: ContactAttachments,
  leadId?: string,
): boolean {
  return filesForLead(data, leadId).some((file) =>
    ["QUEUED", "PROCESSING"].includes(file.extraction?.status ?? ""),
  );
}
export function awaitsExtractionDiscovery(
  data: ContactAttachments,
  leadId?: string,
): boolean {
  return filesForLead(data, leadId).some(
    (file) =>
      file.status === "PENDING_DOWNLOAD" ||
      (file.status === "READY" &&
        !file.extraction &&
        file.extractionStatus !== "SUCCEEDED"),
  );
}
export function canRetryExtraction(file: Attachment): boolean {
  return Boolean(
    file.extraction?.retryable &&
    ["FAILED", "NEEDS_REVIEW", "UNSUPPORTED"].includes(file.extraction.status),
  );
}
export function providerConfidence(value: number | null): string | null {
  return typeof value === "number" && validConfidence(value)
    ? `${Math.round(value * 100)}%`
    : null;
}

/** Poll the viewed lead's active jobs, with a bounded grace period for worker discovery. */
export function watchLeadAttachments(options: {
  load: (signal: AbortSignal) => Promise<ContactAttachments>;
  onData: (data: ContactAttachments) => void;
  onError: (error: unknown) => void;
  signal: AbortSignal;
  leadId?: string;
  isVisible?: () => boolean;
  delayMs?: number;
  discoveryGraceMs?: number;
}): () => void {
  let stopped = false;
  const discoveryDeadline = Date.now() + (options.discoveryGraceMs ?? 60_000);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    options.signal.removeEventListener("abort", stop);
  };
  const active = () => !stopped && !options.signal.aborted;
  const schedule = () => {
    if (active())
      timer = setTimeout(() => void load(true), options.delayMs ?? 3000);
  };
  const load = async (poll: boolean) => {
    if (!active()) return;
    if (poll && options.isVisible && !options.isVisible()) {
      schedule();
      return;
    }
    try {
      const data = await options.load(options.signal);
      if (!active()) return;
      options.onData(data);
      if (
        hasPendingExtraction(data, options.leadId) ||
        (Date.now() < discoveryDeadline &&
          awaitsExtractionDiscovery(data, options.leadId))
      )
        schedule();
    } catch (error) {
      if (active()) options.onError(error);
    }
  };
  options.signal.addEventListener("abort", stop, { once: true });
  void load(false);
  return stop;
}
