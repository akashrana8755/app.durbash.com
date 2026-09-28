import { createHash } from "node:crypto";
import {
  boundedWhatsappText,
  canonicalWhatsappPhone,
} from "../loan-whatsapp/webhook.js";
import { CLOUD_WHATSAPP_OPERATION_TIMEOUT_MS } from "./timeouts.js";

export const MAX_CLOUD_MEDIA_BYTES = 10 * 1024 * 1024;
const MAX_JSON_BYTES = 256 * 1024;
const GRAPH_ORIGIN = "https://graph.facebook.com";
const mediaTypes = ["application/pdf", "image/jpeg", "image/png"] as const;
export type CloudMediaType = (typeof mediaTypes)[number];

export interface CloudWhatsappCredentials {
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly appId: string;
  readonly accessToken: string;
  readonly appSecret: string;
  readonly graphVersion: string;
}

export interface CloudApprovedTemplate {
  readonly id: string;
  readonly name: string;
  readonly language: string;
  readonly category: string;
  readonly components: readonly Record<string, unknown>[];
}

/** Deliberately contains no upstream error body, URL, credentials, or cause. */
export class CloudWhatsappAdapterError extends Error {
  readonly code = "WHATSAPP_CLOUD_PROVIDER_ERROR";
  constructor(message: string) {
    super(message);
    this.name = "CloudWhatsappAdapterError";
  }
}

export class CloudWhatsappTemplateUnavailableError extends CloudWhatsappAdapterError {}

function invalid(message = "Invalid WhatsApp Cloud response"): never {
  throw new CloudWhatsappAdapterError(message);
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}

export function cloudObjectId(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9][0-9]{0,31}$/u.test(value))
    return invalid("Invalid WhatsApp Cloud object ID");
  return value;
}

function messageId(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[^\s\p{Cc}]{1,256}$/u.test(value) ||
    Buffer.byteLength(value) > 256
  )
    return invalid("Invalid WhatsApp Cloud message ID");
  return value;
}

function mediaType(value: unknown): CloudMediaType {
  if (!mediaTypes.includes(value as CloudMediaType))
    return invalid("Unsupported WhatsApp media type");
  return value as CloudMediaType;
}

function templateName(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z0-9_]{1,512}$/u.test(value))
    return invalid("Invalid WhatsApp template name");
  return value;
}

function languageCode(value: unknown): string {
  if (typeof value !== "string" || !/^[a-z]{2,3}(?:_[A-Z]{2})?$/u.test(value))
    return invalid("Invalid WhatsApp template language");
  return value;
}

async function boundedBytes(
  response: Response,
  maxBytes: number,
  signal: AbortSignal,
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (
    declared !== null &&
    (!/^\d+$/u.test(declared) || Number(declared) > maxBytes)
  ) {
    await response.body?.cancel();
    return invalid("WhatsApp Cloud response exceeds size limit");
  }
  if (!response.body) return invalid("Empty WhatsApp Cloud response");
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () =>
      reject(new CloudWhatsappAdapterError("WhatsApp Cloud request timed out"));
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), aborted]);
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes)
        return invalid("WhatsApp Cloud response exceeds size limit");
      chunks.push(next.value);
    }
    if (size === 0) return invalid("Empty WhatsApp Cloud response");
    return Buffer.concat(chunks, size);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Fixed Graph origin and bound credentials: callers cannot select endpoints or another account. */
export function createCloudWhatsappAdapter(
  credentials: CloudWhatsappCredentials,
  fetchImpl: typeof fetch = fetch,
  options: { requestTimeoutMs?: number; operationTimeoutMs?: number } = {},
) {
  const phoneNumberId = cloudObjectId(credentials.phoneNumberId);
  const wabaId = cloudObjectId(credentials.wabaId);
  const appId = cloudObjectId(credentials.appId);
  if (
    !/^v[1-9][0-9]\.0$/u.test(credentials.graphVersion) ||
    !/^[^\s\p{Cc}]{20,4096}$/u.test(credentials.accessToken) ||
    !/^[^\s\p{Cc}]{32,256}$/u.test(credentials.appSecret)
  )
    return invalid("Invalid WhatsApp Cloud credentials");
  const token = credentials.accessToken;
  const graphBase = `${GRAPH_ORIGIN}/${credentials.graphVersion}`;
  const timeoutMs = options.requestTimeoutMs ?? 10_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 30_000)
    return invalid("Invalid WhatsApp Cloud request timeout");
  const operationTimeoutMs =
    options.operationTimeoutMs ?? CLOUD_WHATSAPP_OPERATION_TIMEOUT_MS;
  if (
    !Number.isInteger(operationTimeoutMs) ||
    operationTimeoutMs < 100 ||
    operationTimeoutMs > CLOUD_WHATSAPP_OPERATION_TIMEOUT_MS
  )
    return invalid("Invalid WhatsApp Cloud operation timeout");
  const deadline = () => Date.now() + operationTimeoutMs;

  async function requestBytes(
    url: string,
    init: RequestInit,
    limit: number,
    operationDeadline: number,
  ): Promise<Uint8Array> {
    const remainingMs = Math.min(timeoutMs, operationDeadline - Date.now());
    if (remainingMs <= 0) return invalid("WhatsApp Cloud operation timed out");
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new CloudWhatsappAdapterError("WhatsApp Cloud request timed out"),
        );
      }, remainingMs);
    });
    try {
      return await Promise.race([
        (async () => {
          const response = await fetchImpl(url, {
            ...init,
            redirect: "error",
            signal: controller.signal,
          });
          if (!response.ok) {
            await response.body?.cancel();
            return invalid(`WhatsApp Cloud returned HTTP ${response.status}`);
          }
          return await boundedBytes(response, limit, controller.signal);
        })(),
        deadline,
      ]);
    } catch (error) {
      if (error instanceof CloudWhatsappAdapterError) throw error;
      return invalid("WhatsApp Cloud request failed");
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function graph(
    path: string,
    input: {
      query?: Record<string, string>;
      body?: unknown;
      form?: FormData;
      authorization?: string;
    },
    operationDeadline: number,
  ): Promise<Record<string, unknown>> {
    const url = new URL(`${graphBase}/${path}`);
    for (const [key, value] of Object.entries(input.query ?? {}))
      url.searchParams.set(key, value);
    const bytes = await requestBytes(
      url.href,
      {
        method:
          input.body === undefined && input.form === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${input.authorization ?? token}`,
          ...(input.body === undefined
            ? {}
            : { "content-type": "application/json" }),
        },
        ...(input.form === undefined
          ? input.body === undefined
            ? {}
            : { body: JSON.stringify(input.body) }
          : { body: input.form }),
      },
      MAX_JSON_BYTES,
      operationDeadline,
    );
    try {
      const data = record(
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        ) as unknown,
      );
      if (data["error"] !== undefined)
        return invalid("WhatsApp Cloud rejected the request");
      return data;
    } catch (error) {
      if (error instanceof CloudWhatsappAdapterError) throw error;
      return invalid();
    }
  }

  async function send(
    body: Record<string, unknown>,
    operationDeadline: number,
  ): Promise<{ providerMessageId: string }> {
    const data = await graph(
      `${phoneNumberId}/messages`,
      {
        body: {
          messaging_product: "whatsapp",
          recipient_type: "individual",
          ...body,
        },
      },
      operationDeadline,
    );
    const messages = data["messages"];
    if (!Array.isArray(messages) || messages.length !== 1) return invalid();
    return { providerMessageId: messageId(record(messages[0])["id"]) };
  }

  // Construct pagination locally. Never follow a provider-supplied URL containing credentials.
  async function allPages(
    path: string,
    query: Record<string, string>,
    operationDeadline: number,
  ): Promise<Record<string, unknown>[]> {
    const result: Record<string, unknown>[] = [];
    let after: string | undefined;
    for (let page = 0; page < 10; page++) {
      const response = await graph(
        path,
        {
          query: { ...query, limit: "100", ...(after ? { after } : {}) },
        },
        operationDeadline,
      );
      if (!Array.isArray(response["data"]) || response["data"].length > 100)
        return invalid();
      result.push(...response["data"].map(record));
      const paging =
        response["paging"] === undefined
          ? undefined
          : record(response["paging"]);
      if (!paging?.["next"]) return result;
      const cursor = record(paging["cursors"])["after"];
      if (
        typeof cursor !== "string" ||
        !/^[^\s\p{Cc}]{1,2048}$/u.test(cursor) ||
        cursor === after
      )
        return invalid();
      after = cursor;
    }
    return invalid("WhatsApp Cloud pagination exceeds limit");
  }

  async function listApprovedTemplates(
    name?: string,
    operationDeadline = deadline(),
  ): Promise<CloudApprovedTemplate[]> {
    const values = await allPages(
      `${wabaId}/message_templates`,
      {
        fields: "id,name,language,status,category,components",
        ...(name === undefined ? {} : { name: templateName(name) }),
      },
      operationDeadline,
    );
    return values
      .filter((value) => value["status"] === "APPROVED")
      .map((value) => {
        if (
          !Array.isArray(value["components"]) ||
          value["components"].length > 20 ||
          typeof value["category"] !== "string"
        )
          return invalid();
        return {
          id: cloudObjectId(value["id"]),
          name: templateName(value["name"]),
          language: languageCode(value["language"]),
          category: value["category"].slice(0, 64),
          components: value["components"].map(record),
        };
      });
  }

  async function sendTemplate(
    input: {
      recipient: string;
      template: { name: string; language: string };
      parameters?: readonly (
        string | { text: string; parameterName?: string }
      )[];
      /** The explicit Owner test action only supports static BODY-only templates. */
      requireStaticBody?: boolean;
    },
    operationDeadline: number,
    templates?: readonly CloudApprovedTemplate[],
  ): Promise<{ providerMessageId: string }> {
    const recipient = canonicalWhatsappPhone(input.recipient);
    const name = templateName(input.template.name);
    const language = languageCode(input.template.language);
    const parameters = input.parameters ?? [];
    if (!Array.isArray(parameters) || parameters.length > 20)
      return invalid("Invalid WhatsApp template parameters");
    const resolved = parameters.map(
      (parameter: string | { text: string; parameterName?: string }) => {
        const text = boundedWhatsappText(
          typeof parameter === "string" ? parameter : parameter.text,
        );
        const parameterName =
          typeof parameter === "string" ? undefined : parameter.parameterName;
        if (
          parameterName !== undefined &&
          !/^[a-z_][a-z0-9_]{0,63}$/u.test(parameterName)
        )
          return invalid("Invalid WhatsApp named template parameter");
        return {
          type: "text",
          text,
          ...(parameterName === undefined
            ? {}
            : { parameter_name: parameterName }),
        };
      },
    );
    const approved = (
      templates ?? (await listApprovedTemplates(name, operationDeadline))
    ).find(
      (template) => template.name === name && template.language === language,
    );
    if (!approved)
      throw new CloudWhatsappTemplateUnavailableError(
        "The WhatsApp template is not approved for this account and language",
      );
    if (
      input.requireStaticBody &&
      (resolved.length !== 0 ||
        approved.components.length !== 1 ||
        approved.components.some(
          (component) =>
            component["type"] !== "BODY" ||
            typeof component["text"] !== "string" ||
            /\{\{/.test(component["text"]),
        ))
    )
      throw new CloudWhatsappTemplateUnavailableError(
        "The WhatsApp test template must contain only static body text",
      );
    return send(
      {
        to: recipient,
        type: "template",
        template: {
          name,
          language: { code: language },
          ...(resolved.length
            ? { components: [{ type: "body", parameters: resolved }] }
            : {}),
        },
      },
      operationDeadline,
    );
  }

  return {
    listApprovedTemplates: (name?: string) => listApprovedTemplates(name),
    async validateConnection(): Promise<{
      displayPhoneNumber: string;
      verifiedName: string;
      templates: CloudApprovedTemplate[];
    }> {
      const operationDeadline = deadline();
      const debug = record(
        (
          await graph(
            "debug_token",
            {
              query: { input_token: token },
              authorization: `${appId}|${credentials.appSecret}`,
            },
            operationDeadline,
          )
        )["data"],
      );
      const scopes = debug["scopes"];
      const now = Date.now() / 1000;
      if (
        debug["is_valid"] !== true ||
        debug["app_id"] !== appId ||
        !Array.isArray(scopes) ||
        !["whatsapp_business_messaging", "whatsapp_business_management"].every(
          (scope) => scopes.includes(scope),
        ) ||
        [debug["expires_at"], debug["data_access_expires_at"]].some(
          (expiry) =>
            typeof expiry !== "number" || (expiry !== 0 && expiry <= now),
        )
      )
        return invalid(
          "WhatsApp Cloud token is invalid, expired, or missing required permissions",
        );
      const phones = await allPages(
        `${wabaId}/phone_numbers`,
        {
          fields: "id,display_phone_number,verified_name",
        },
        operationDeadline,
      );
      const phone = phones.find((value) => value["id"] === phoneNumberId);
      if (!phone)
        return invalid(
          "WhatsApp phone number does not belong to the configured business account",
        );
      if (
        typeof phone["display_phone_number"] !== "string" ||
        typeof phone["verified_name"] !== "string" ||
        phone["display_phone_number"].length > 64 ||
        phone["verified_name"].length > 256
      )
        return invalid();
      return {
        displayPhoneNumber: phone["display_phone_number"],
        verifiedName: phone["verified_name"],
        templates: await listApprovedTemplates(undefined, operationDeadline),
      };
    },

    async sendText(input: {
      recipient: string;
      text: string;
    }): Promise<{ providerMessageId: string }> {
      return send(
        {
          to: canonicalWhatsappPhone(input.recipient),
          type: "text",
          text: { body: boundedWhatsappText(input.text) },
        },
        deadline(),
      );
    },

    async sendDocument(input: {
      recipient: string;
      caption: string;
      fileName: string;
      mimeType: string;
      bytes: Uint8Array;
    }): Promise<{ providerMessageId: string }> {
      const operationDeadline = deadline();
      const recipient = canonicalWhatsappPhone(input.recipient);
      const mimeType = mediaType(input.mimeType);
      if (
        typeof input.caption !== "string" ||
        input.caption.length > 1024 ||
        input.caption.includes("\u0000") ||
        typeof input.fileName !== "string" ||
        !input.fileName.trim() ||
        input.fileName.length > 180 ||
        /[\\/\p{Cc}]/u.test(input.fileName) ||
        !(input.bytes instanceof Uint8Array) ||
        !input.bytes.byteLength ||
        input.bytes.byteLength >
          (mimeType === "application/pdf"
            ? MAX_CLOUD_MEDIA_BYTES
            : 5 * 1024 * 1024)
      )
        return invalid("Invalid outgoing WhatsApp document");
      const form = new FormData();
      form.set("messaging_product", "whatsapp");
      form.set("type", mimeType);
      form.set(
        "file",
        new Blob([new Uint8Array(input.bytes)], { type: mimeType }),
        input.fileName,
      );
      const uploaded = await graph(
        `${phoneNumberId}/media`,
        { form },
        operationDeadline,
      );
      const id = cloudObjectId(uploaded["id"]);
      return mimeType === "application/pdf"
        ? send(
            {
              to: recipient,
              type: "document",
              document: {
                id,
                caption: input.caption,
                filename: input.fileName,
              },
            },
            operationDeadline,
          )
        : send(
            {
              to: recipient,
              type: "image",
              image: { id, caption: input.caption },
            },
            operationDeadline,
          );
    },

    /** Approval and sending share one deadline, including workspace template resolution. */
    sendTemplate: (input: Parameters<typeof sendTemplate>[0]) =>
      sendTemplate(input, deadline()),
    async sendResolvedTemplate(input: {
      recipient: string;
      resolve: (
        templates: readonly CloudApprovedTemplate[],
      ) => Omit<Parameters<typeof sendTemplate>[0], "recipient">;
    }): Promise<{ providerMessageId: string }> {
      const operationDeadline = deadline();
      const templates = await listApprovedTemplates(
        undefined,
        operationDeadline,
      );
      return sendTemplate(
        { recipient: input.recipient, ...input.resolve(templates) },
        operationDeadline,
        templates,
      );
    },

    async downloadMedia(input: {
      mediaId: string;
      mimeType?: string;
      sha256?: string;
    }): Promise<{ bytes: Uint8Array; mimeType: CloudMediaType }> {
      const operationDeadline = deadline();
      const id = cloudObjectId(input.mediaId);
      // phone_number_id makes Meta check media ownership before returning a URL.
      const metadata = await graph(
        id,
        {
          query: { phone_number_id: phoneNumberId },
        },
        operationDeadline,
      );
      if (
        metadata["id"] !== id ||
        typeof metadata["file_size"] !== "number" ||
        !Number.isInteger(metadata["file_size"]) ||
        metadata["file_size"] < 1 ||
        metadata["file_size"] > MAX_CLOUD_MEDIA_BYTES
      )
        return invalid("Invalid WhatsApp media metadata");
      const mimeType = mediaType(metadata["mime_type"]);
      if (input.mimeType !== undefined && input.mimeType !== mimeType)
        return invalid("WhatsApp media type does not match");
      let url: URL;
      try {
        url = new URL(String(metadata["url"]));
      } catch {
        return invalid("Invalid WhatsApp media URL");
      }
      if (
        url.protocol !== "https:" ||
        url.hostname !== "lookaside.fbsbx.com" ||
        url.port ||
        url.username ||
        url.password ||
        url.hash
      )
        return invalid("WhatsApp media URL is not an allowed Meta endpoint");
      const bytes = await requestBytes(
        url.href,
        { headers: { authorization: `Bearer ${token}` } },
        MAX_CLOUD_MEDIA_BYTES,
        operationDeadline,
      );
      if (bytes.byteLength !== metadata["file_size"])
        return invalid("WhatsApp media size does not match");
      for (const digest of [metadata["sha256"], input.sha256]) {
        if (digest === undefined) continue;
        if (
          typeof digest !== "string" ||
          !/^(?:[a-fA-F0-9]{64}|[A-Za-z0-9+/]{43}=)$/u.test(digest)
        )
          return invalid("Invalid WhatsApp media digest");
        const hex = /^[a-fA-F0-9]{64}$/u.test(digest)
          ? digest.toLowerCase()
          : Buffer.from(digest, "base64").toString("hex");
        if (createHash("sha256").update(bytes).digest("hex") !== hex)
          return invalid("WhatsApp media digest does not match");
      }
      return { bytes, mimeType };
    },
  };
}

export type CloudWhatsappAdapter = ReturnType<
  typeof createCloudWhatsappAdapter
>;
