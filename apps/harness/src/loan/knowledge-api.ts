import { loanFetch } from "./staff-http";
import { endpointUrl } from "../api";
import type { KnowledgeSourceLocation } from "@durbash/knowledge";

export const MAX_KNOWLEDGE_FILE_BYTES = 512 * 1024;

export type KnowledgeContent =
  | { sourceType: "TEXT"; text: string }
  | { sourceType: "MARKDOWN"; markdown: string }
  | {
      sourceType: "PDF";
      mediaType: "application/pdf";
      artifactBase64: string;
      fileName: string;
    }
  | {
      sourceType: "MANUAL_FAQ";
      entries: { question: string; answer: string }[];
    };

export type EvidenceLocation = KnowledgeSourceLocation;

export function evidenceLocationLabel(location: EvidenceLocation): string {
  switch (location.kind) {
    case "PDF":
      return `Page ${location.pageNumber}`;
    case "MANUAL_FAQ":
      return `FAQ ${location.entryNumber}`;
    case "MARKDOWN":
      return `${location.headingPath.length ? `${location.headingPath.join(" › ")} · ` : ""}Lines ${location.startLine}–${location.endLine}`;
    case "TEXT":
      return `Lines ${location.startLine}–${location.endLine}`;
  }
}

export async function readKnowledgeFile(file: File): Promise<KnowledgeContent> {
  if (!file.size) throw new Error("Choose a file containing document text.");
  if (file.size > MAX_KNOWLEDGE_FILE_BYTES)
    throw new Error("This document exceeds the 512 KB upload limit.");
  const extension = file.name.toLowerCase().split(".").at(-1);
  if (extension === "pdf") {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return {
      sourceType: "PDF",
      mediaType: "application/pdf",
      artifactBase64: btoa(binary),
      fileName: file.name,
    };
  }
  if (extension !== "txt" && extension !== "md" && extension !== "markdown") {
    throw new Error(
      "Choose a text PDF, TXT, or Markdown file. Scans and images need text extraction before uploading.",
    );
  }
  const text = await file.text();
  if (!text.trim())
    throw new Error("The document is empty. Choose a file containing text.");
  return extension === "txt"
    ? { sourceType: "TEXT", text }
    : { sourceType: "MARKDOWN", markdown: text };
}

export function knowledgeErrorMessage(error: unknown): string {
  return error instanceof Error
    ? error.message
    : "Unable to complete this request. Please try again.";
}

export class KnowledgeApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "KnowledgeApiError";
  }
}

export async function knowledgeRequest<T>(
  token: string,
  path: string,
  options: {
    method?: "GET" | "POST" | "PATCH" | "PUT";
    body?: unknown;
    signal?: AbortSignal;
    idempotencyKey?: string;
  } = {},
): Promise<T> {
  if (!token.trim())
    throw new KnowledgeApiError(
      401,
      "Connect your workspace to load its knowledge database.",
    );
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.method && options.method !== "GET")
    headers["Idempotency-Key"] = options.idempotencyKey ?? crypto.randomUUID();
  let response: Response;
  try {
    response = await loanFetch(token, endpointUrl(`/api/v1/knowledge${path}`), {
      method: options.method ?? "GET",
      headers,
      body:
        options.body === undefined ? undefined : JSON.stringify(options.body),
      signal: options.signal,
    });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError")
      throw error;
    throw new Error(
      "The knowledge server is unavailable. Check the connection and try again.",
      { cause: error },
    );
  }
  const raw = await response.text();
  let payload: unknown;
  try {
    payload = raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const errorPayload =
      payload && typeof payload === "object" && "error" in payload
        ? payload.error
        : payload;
    const detail =
      errorPayload &&
      typeof errorPayload === "object" &&
      "message" in errorPayload &&
      typeof errorPayload.message === "string"
        ? errorPayload.message
        : "";
    const message =
      response.status === 401
        ? "Your workspace session has expired or the token is invalid. Reconnect using the workspace connection to continue."
        : response.status === 403
          ? "Your account does not have permission to manage this knowledge."
          : response.status === 409
            ? detail ||
              "This document changed while you were reviewing it. Refresh and review the latest version."
            : response.status === 413
              ? "This upload is too large. Choose a document up to 512 KB."
              : response.status === 400
                ? detail ||
                  "Check the document and form fields, then try again."
                : detail ||
                  `The request failed (${response.status}). Please try again.`;
    throw new KnowledgeApiError(response.status, message);
  }
  if (payload === null)
    throw new Error("The knowledge server returned an invalid response.");
  return payload as T;
}
