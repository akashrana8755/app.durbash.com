import type { MessageTemplate } from "./types";
import { loanFetch, STAFF_SESSION } from "./staff-http";

export type WhatsappCloudErrorCode =
  | "INVALID_CREDENTIALS"
  | "PERMISSION_DENIED"
  | "PHONE_UNAVAILABLE"
  | "TEMPLATE_UNAVAILABLE"
  | "RATE_LIMITED"
  | "PROVIDER_UNAVAILABLE"
  | "INVALID_RESPONSE"
  | "TIMEOUT"
  | "LIVE_DISABLED";

export interface WhatsappCloudSettings {
  revision: number;
  storageAvailable: boolean;
  runtimeAvailable: boolean;
  connectionId: string | null;
  accountId: string | null;
  phoneNumberId: string;
  wabaId: string;
  appId: string;
  tokenLast4: string | null;
  hasAppSecret: boolean;
  graphVersion: string;
  webhookUrl: string | null;
  validationStatus: "NOT_CONFIGURED" | "UNTESTED" | "CONNECTED" | "FAILED";
  testedAt: string | null;
  lastErrorCode: WhatsappCloudErrorCode | null;
  webhookVerifiedAt: string | null;
  enabled: boolean;
  enabledAt: string | null;
  campaignIds: string[];
  eligibleCampaigns: { id: string; name: string }[];
  updatedAt: string | null;
  updatedBy: { principalId: string; displayName: string } | null;
}

export interface WhatsappCloudDraft {
  revision: number;
  phoneNumberId: string;
  wabaId: string;
  appId: string;
  accessToken?: string;
  appSecret?: string;
}

export interface WhatsappCloudReplacement extends WhatsappCloudDraft {
  connectionId: string;
  accessToken: string;
}

export interface WhatsappCloudTemplate {
  id: string;
  name: string;
  language: string;
  category: string;
  body: string;
  parameters: string[];
  header?: MessageTemplate["header"];
  footer?: string;
  buttons?: MessageTemplate["buttons"];
}

export interface WhatsappCloudTestResult {
  success: boolean;
  errorCode: WhatsappCloudErrorCode | null;
  checkedAt: string;
  persisted: boolean;
  settings: WhatsappCloudSettings;
}

export class WhatsappCloudRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const errorCodes: WhatsappCloudErrorCode[] = [
  "INVALID_CREDENTIALS",
  "PERMISSION_DENIED",
  "PHONE_UNAVAILABLE",
  "TEMPLATE_UNAVAILABLE",
  "RATE_LIMITED",
  "PROVIDER_UNAVAILABLE",
  "INVALID_RESPONSE",
  "TIMEOUT",
  "LIVE_DISABLED",
];
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const nullableString = (value: unknown): value is string | null =>
  value === null || typeof value === "string";
const nullableDate = (value: unknown): value is string | null =>
  value === null ||
  (typeof value === "string" && Number.isFinite(Date.parse(value)));
const errorCode = (value: unknown): value is WhatsappCloudErrorCode | null =>
  value === null || errorCodes.includes(value as WhatsappCloudErrorCode);
const invalidResponse = () =>
  new Error(
    "The WhatsApp Cloud settings response could not be read. Reload to try again.",
  );

export function parseWhatsappCloudSettings(
  value: unknown,
): WhatsappCloudSettings {
  if (
    !record(value) ||
    !Number.isSafeInteger(value.revision) ||
    Number(value.revision) < 0 ||
    typeof value.storageAvailable !== "boolean" ||
    typeof value.runtimeAvailable !== "boolean" ||
    !nullableString(value.connectionId) ||
    !nullableString(value.accountId) ||
    ![value.phoneNumberId, value.wabaId, value.appId].every(
      (id) => typeof id === "string" && /^(?:[0-9]{1,32})?$/.test(id),
    ) ||
    !(
      value.tokenLast4 === null ||
      (typeof value.tokenLast4 === "string" &&
        /^[A-Za-z0-9_-]{4}$/.test(value.tokenLast4))
    ) ||
    typeof value.hasAppSecret !== "boolean" ||
    typeof value.graphVersion !== "string" ||
    !nullableString(value.webhookUrl) ||
    !["NOT_CONFIGURED", "UNTESTED", "CONNECTED", "FAILED"].includes(
      String(value.validationStatus),
    ) ||
    !nullableDate(value.testedAt) ||
    !errorCode(value.lastErrorCode) ||
    !nullableDate(value.webhookVerifiedAt) ||
    typeof value.enabled !== "boolean" ||
    !nullableDate(value.enabledAt) ||
    !Array.isArray(value.campaignIds) ||
    !value.campaignIds.every((id) => typeof id === "string") ||
    !Array.isArray(value.eligibleCampaigns) ||
    !value.eligibleCampaigns.every(
      (campaign) =>
        record(campaign) &&
        typeof campaign.id === "string" &&
        typeof campaign.name === "string",
    ) ||
    !nullableDate(value.updatedAt) ||
    !(
      value.updatedBy === null ||
      (record(value.updatedBy) &&
        typeof value.updatedBy.principalId === "string" &&
        typeof value.updatedBy.displayName === "string")
    )
  )
    throw invalidResponse();
  // Select public metadata explicitly; returned credentials must never enter state.
  return {
    revision: Number(value.revision),
    storageAvailable: value.storageAvailable,
    runtimeAvailable: value.runtimeAvailable,
    connectionId: value.connectionId,
    accountId: value.accountId,
    phoneNumberId: value.phoneNumberId as string,
    wabaId: value.wabaId as string,
    appId: value.appId as string,
    tokenLast4: value.tokenLast4,
    hasAppSecret: value.hasAppSecret,
    graphVersion: value.graphVersion,
    webhookUrl: value.webhookUrl,
    validationStatus:
      value.validationStatus as WhatsappCloudSettings["validationStatus"],
    testedAt: value.testedAt,
    lastErrorCode: value.lastErrorCode,
    webhookVerifiedAt: value.webhookVerifiedAt,
    enabled: value.enabled,
    enabledAt: value.enabledAt,
    campaignIds: [...value.campaignIds] as string[],
    eligibleCampaigns: value.eligibleCampaigns.map(
      (campaign: { id: string; name: string }) => ({
        id: campaign.id,
        name: campaign.name,
      }),
    ),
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
  body?: object,
  signal?: AbortSignal,
): Promise<unknown> {
  let response: Response;
  try {
    response = await loanFetch(
      STAFF_SESSION,
      `/api/v1/loan-whatsapp-cloud${suffix}`,
      {
        method,
        signal: signal
          ? AbortSignal.any([signal, AbortSignal.timeout(45_000)])
          : AbortSignal.timeout(45_000),
        ...(body
          ? {
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify(body),
            }
          : {}),
      },
    );
  } catch {
    throw new Error(
      "The WhatsApp Cloud request did not finish. Reload before trying again.",
    );
  }
  if (!response.ok) {
    const payload: unknown = await response.json().catch(() => null);
    const failure =
      record(payload) && record(payload.error) ? payload.error : null;
    const templateError =
      suffix.startsWith("/templates/") &&
      failure &&
      typeof failure.code === "string" &&
      [
        "TEMPLATE_VALIDATION_FAILED",
        "TEMPLATE_SUBMISSION_PENDING",
        "TEMPLATE_NAME_CONFLICT",
        "TEMPLATE_SUBMISSION_REJECTED",
        "TEMPLATE_CONFIGURATION_CHANGED",
        "TEMPLATE_UNAVAILABLE",
        "PROVIDER_UNAVAILABLE",
      ].some(
        (code) =>
          failure.code === code || String(failure.code).endsWith(`_${code}`),
      ) &&
      typeof failure.message === "string" &&
      failure.message.length <= 1000
        ? failure.message
        : null;
    // Only known application failures expose sanitized, actionable template messages.
    const message =
      response.status === 401
        ? "Sign in again to manage WhatsApp Cloud settings."
        : response.status === 403
          ? "Only the workspace Owner can manage WhatsApp Cloud settings."
          : response.status === 409
            ? suffix === "/replace"
              ? "The connection could not be replaced. Settings may have changed or messages may still be processing. Reload, check that the replacement uses a different phone, account or Meta app, and try again when processing has finished."
              : "WhatsApp Cloud settings changed or this action is not ready. Reload and check the setup requirements."
            : response.status === 400 || response.status === 422
              ? "Check the entered details and setup requirements, then try again."
              : response.status === 429
                ? "Too many requests. Wait a moment before trying again."
                : "WhatsApp Cloud settings are temporarily unavailable. Reload to try again.";
    throw new WhatsappCloudRequestError(
      response.status,
      templateError ?? message,
    );
  }
  return response.json().catch(() => {
    throw invalidResponse();
  });
}

function parseTestResult(value: unknown): WhatsappCloudTestResult {
  if (
    !record(value) ||
    typeof value.success !== "boolean" ||
    !errorCode(value.errorCode) ||
    typeof value.persisted !== "boolean" ||
    typeof value.checkedAt !== "string" ||
    !Number.isFinite(Date.parse(value.checkedAt))
  )
    throw invalidResponse();
  return {
    success: value.success,
    errorCode: value.errorCode,
    persisted: value.persisted,
    checkedAt: value.checkedAt,
    settings: parseWhatsappCloudSettings(value.settings),
  };
}

export async function readWhatsappCloudSettings(signal?: AbortSignal) {
  return parseWhatsappCloudSettings(
    await request("GET", "", undefined, signal),
  );
}
export async function saveWhatsappCloudSettings(draft: WhatsappCloudDraft) {
  return parseWhatsappCloudSettings(await request("PUT", "", draft));
}
export async function replaceWhatsappCloudSettings(
  draft: WhatsappCloudReplacement,
) {
  return parseWhatsappCloudSettings(await request("POST", "/replace", draft));
}
export async function validateWhatsappCloudSettings(revision: number) {
  return parseTestResult(await request("POST", "/validate", { revision }));
}
export async function sendWhatsappCloudTest(input: {
  revision: number;
  recipient: string;
  templateName: string;
  language: string;
}) {
  return parseTestResult(await request("POST", "/test-message", input));
}
export async function activateWhatsappCloud(
  revision: number,
  campaignIds: string[],
) {
  return parseWhatsappCloudSettings(
    await request("POST", "/activate", { revision, campaignIds }),
  );
}
export async function deactivateWhatsappCloud(revision: number) {
  return parseWhatsappCloudSettings(
    await request("POST", "/deactivate", { revision }),
  );
}
export async function importWhatsappCloudTemplate(
  revision: number,
  templateId: string,
) {
  const result = await request("POST", "/templates/import", {
    revision,
    templateId,
  });
  if (
    !record(result) ||
    typeof result.templateId !== "string" ||
    !result.templateId.startsWith("meta_")
  )
    throw invalidResponse();
  return {
    templateId: result.templateId,
    settings: parseWhatsappCloudSettings(result.settings),
  };
}
export async function revealWhatsappVerifyToken() {
  const result = await request("POST", "/verify-token");
  if (
    !record(result) ||
    typeof result.verifyToken !== "string" ||
    !/^[A-Za-z0-9_-]{16,256}$/.test(result.verifyToken) ||
    !Number.isSafeInteger(result.revision) ||
    Number(result.revision) < 0
  )
    throw invalidResponse();
  return { verifyToken: result.verifyToken, revision: Number(result.revision) };
}
export async function readWhatsappCloudTemplates(): Promise<
  WhatsappCloudTemplate[]
> {
  const result = await request("GET", "/templates");
  if (!record(result) || !Array.isArray(result.templates))
    throw invalidResponse();
  return result.templates.map(parseWhatsappCloudTemplate);
}

export function parseWhatsappCloudTemplate(
  template: unknown,
): WhatsappCloudTemplate {
  if (
    !record(template) ||
    ![
      template.id,
      template.name,
      template.language,
      template.category,
      template.body,
    ].every((field) => typeof field === "string") ||
    !Array.isArray(template.parameters) ||
    !template.parameters.every((parameter) => typeof parameter === "string")
  )
    throw invalidResponse();
  let header: MessageTemplate["header"];
  if (template.header !== undefined) {
    if (
      !record(template.header) ||
      !["TEXT", "IMAGE", "VIDEO", "DOCUMENT"].includes(
        String(template.header.format),
      ) ||
      ["text", "exampleHandle", "mediaUrl", "filename"].some(
        (key) =>
          template.header &&
          record(template.header) &&
          template.header[key] !== undefined &&
          typeof template.header[key] !== "string",
      )
    )
      throw invalidResponse();
    const value = template.header;
    header = {
      format: value.format as NonNullable<MessageTemplate["header"]>["format"],
      ...(typeof value.text === "string" ? { text: value.text } : {}),
      ...(typeof value.exampleHandle === "string"
        ? { exampleHandle: value.exampleHandle }
        : {}),
      ...(typeof value.mediaUrl === "string"
        ? { mediaUrl: value.mediaUrl }
        : {}),
      ...(typeof value.filename === "string"
        ? { filename: value.filename }
        : {}),
    };
  }
  if (template.footer !== undefined && typeof template.footer !== "string")
    throw invalidResponse();
  let buttons: MessageTemplate["buttons"];
  if (template.buttons !== undefined) {
    if (!Array.isArray(template.buttons)) throw invalidResponse();
    buttons = template.buttons.map((button: unknown) => {
      if (
        !record(button) ||
        !["QUICK_REPLY", "URL", "PHONE_NUMBER"].includes(String(button.type)) ||
        typeof button.text !== "string" ||
        (button.url !== undefined && typeof button.url !== "string") ||
        (button.phoneNumber !== undefined &&
          typeof button.phoneNumber !== "string")
      )
        throw invalidResponse();
      return {
        type: button.type as NonNullable<
          MessageTemplate["buttons"]
        >[number]["type"],
        text: button.text,
        ...(typeof button.url === "string" ? { url: button.url } : {}),
        ...(typeof button.phoneNumber === "string"
          ? { phoneNumber: button.phoneNumber }
          : {}),
      };
    });
  }
  return {
    id: template.id as string,
    name: template.name as string,
    language: template.language as string,
    category: template.category as string,
    body: template.body as string,
    parameters: [...template.parameters] as string[],
    ...(header ? { header } : {}),
    ...(typeof template.footer === "string" ? { footer: template.footer } : {}),
    ...(buttons ? { buttons } : {}),
  };
}

function parseTemplateUpdate(value: unknown): {
  templateId?: string;
  updated: number;
} {
  if (
    !record(value) ||
    !Number.isSafeInteger(value.updated) ||
    Number(value.updated) < 0 ||
    (value.templateId !== undefined && typeof value.templateId !== "string")
  )
    throw invalidResponse();
  return {
    updated: Number(value.updated),
    ...(typeof value.templateId === "string"
      ? { templateId: value.templateId }
      : {}),
  };
}
export async function submitWhatsappCloudTemplate(templateId: string) {
  return parseTemplateUpdate(
    await request("POST", "/templates/submit", { templateId }),
  );
}
export async function refreshWhatsappCloudTemplates(templateId?: string) {
  return parseTemplateUpdate(
    await request(
      "POST",
      "/templates/refresh",
      templateId ? { templateId } : {},
    ),
  );
}
export async function uploadWhatsappCloudTemplateSample(input: {
  fileName: string;
  mimeType: string;
  base64: string;
}) {
  const value = await request("POST", "/templates/sample", input);
  if (
    !record(value) ||
    typeof value.handle !== "string" ||
    !value.handle.trim()
  )
    throw invalidResponse();
  return { handle: value.handle };
}
