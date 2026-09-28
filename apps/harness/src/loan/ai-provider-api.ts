import { loanFetch, STAFF_SESSION } from "./staff-http";

export interface AIProviderSettings {
  revision: number;
  storageAvailable: boolean;
  source: "workspace" | "environment" | "none";
  keyLast4: string | null;
  conversationModel: string;
  documentModel: string;
  allowedModels: string[];
  connectionStatus: "NOT_CONFIGURED" | "UNTESTED" | "CONNECTED" | "FAILED";
  testedAt: string | null;
  lastErrorCode: string | null;
  updatedAt: string | null;
  updatedBy: { principalId: string; displayName: string } | null;
}

export interface AIProviderDraft {
  revision: number;
  conversationModel: string;
  documentModel: string;
  apiKey?: string;
}

export interface AIProviderTestResult {
  success: boolean;
  checkedAt: string;
  errorCode: string | null;
  persisted: boolean;
  settings: AIProviderSettings;
}

export class AIProviderRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const invalidResponse = () =>
  new Error("The AI settings response could not be read. Reload to try again.");
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const nullableDate = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === "string" && Number.isFinite(Date.parse(value)));

export function parseAIProviderSettings(value: unknown): AIProviderSettings {
  if (
    !record(value) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 0 ||
    typeof value.storageAvailable !== "boolean" ||
    !["workspace", "environment", "none"].includes(String(value.source)) ||
    !(
      value.keyLast4 === null ||
      (typeof value.keyLast4 === "string" &&
        /^[A-Za-z0-9_-]{4}$/.test(value.keyLast4))
    ) ||
    typeof value.conversationModel !== "string" ||
    typeof value.documentModel !== "string" ||
    !Array.isArray(value.allowedModels) ||
    !value.allowedModels.length ||
    !value.allowedModels.every(
      (model) =>
        typeof model === "string" && /^[a-zA-Z0-9._:-]{1,120}$/.test(model),
    ) ||
    !["NOT_CONFIGURED", "UNTESTED", "CONNECTED", "FAILED"].includes(
      String(value.connectionStatus),
    ) ||
    !nullableDate(value.testedAt) ||
    !nullableDate(value.updatedAt) ||
    !nullableString(value.lastErrorCode) ||
    !(
      value.updatedBy === null ||
      (record(value.updatedBy) &&
        typeof value.updatedBy.principalId === "string" &&
        typeof value.updatedBy.displayName === "string")
    )
  )
    throw invalidResponse();
  // Keep only the public fields: the saved credential never enters page state.
  return {
    revision: Number(value.revision),
    storageAvailable: value.storageAvailable,
    source: value.source as AIProviderSettings["source"],
    keyLast4: value.keyLast4,
    conversationModel: value.conversationModel,
    documentModel: value.documentModel,
    allowedModels: value.allowedModels as string[],
    connectionStatus:
      value.connectionStatus as AIProviderSettings["connectionStatus"],
    testedAt: value.testedAt,
    lastErrorCode: value.lastErrorCode,
    updatedAt: value.updatedAt,
    updatedBy:
      value.updatedBy === null
        ? null
        : {
            principalId: value.updatedBy.principalId as string,
            displayName: value.updatedBy.displayName as string,
          },
  };
}

async function request(
  method: "GET" | "PUT" | "POST",
  suffix = "",
  draft?: AIProviderDraft,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await loanFetch(
      STAFF_SESSION,
      `/api/v1/loan-ai-provider${suffix}`,
      {
        method,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
          : AbortSignal.timeout(method === "POST" ? 45_000 : 20_000),
        ...(draft
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(draft),
            }
          : {}),
      },
    );
  } catch {
    throw new Error(
      "The AI settings request did not finish. Reload before trying again.",
    );
  }
  if (!response.ok) {
    // Never surface a provider response, URL, or echoed credential in the UI.
    const message =
      response.status === 401
        ? "Sign in again to manage AI settings."
        : response.status === 403
          ? "Only the workspace Owner can manage AI settings."
          : response.status === 409
            ? "AI settings changed in another session. Reload before saving again."
            : response.status === 400 || response.status === 422
              ? "Check the API key and selected models, then try again."
              : response.status === 429
                ? "Too many requests. Wait a moment before trying again."
                : "AI settings are temporarily unavailable. Reload to try again.";
    throw new AIProviderRequestError(response.status, message);
  }
  return response.json().catch(() => {
    throw invalidResponse();
  });
}

export async function readAIProviderSettings(signal?: AbortSignal) {
  return parseAIProviderSettings(await request("GET", "", undefined, signal));
}

export async function saveAIProviderSettings(draft: AIProviderDraft) {
  return parseAIProviderSettings(await request("PUT", "", draft));
}

export async function testAIProviderSettings(
  draft: AIProviderDraft,
): Promise<AIProviderTestResult> {
  const result = await request("POST", "/test", draft);
  if (
    !record(result) ||
    typeof result.success !== "boolean" ||
    typeof result.persisted !== "boolean" ||
    typeof result.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(result.checkedAt)) ||
    !nullableString(result.errorCode)
  )
    throw invalidResponse();
  return {
    success: result.success,
    checkedAt: result.checkedAt,
    errorCode: result.errorCode,
    persisted: result.persisted,
    settings: parseAIProviderSettings(result.settings),
  };
}
