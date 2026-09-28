import { createHash, createHmac, timingSafeEqual } from "node:crypto";

export const MAX_WHATSAPP_WEBHOOK_BYTES = 65_536;
export const MAX_WHATSAPP_WEBHOOK_MESSAGES = 20;
export const MAX_WHATSAPP_TEXT_LENGTH = 4_096;

/** Authenticated provider data only. Tenant and campaign identity are resolved server-side. */
export interface VerifiedWhatsappMessage {
  readonly accountId: string;
  readonly providerMessageId: string;
  readonly sender: string;
  readonly text: string;
  readonly occurredAt: string;
  readonly payloadHash: string;
  readonly quotedProviderMessageId?: string;
  readonly media?: {
    readonly id: string;
    readonly mimeType: "application/pdf" | "image/jpeg" | "image/png";
    readonly fileName: string;
    readonly sha256?: string;
  };
}

export class WhapWebhookError extends Error {
  constructor(
    readonly statusCode: 400 | 401 | 413,
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "WhapWebhookError";
  }
}

function invalid(message: string): never {
  throw new WhapWebhookError(400, "WHATSAPP_WEBHOOK_INVALID", message);
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return invalid("Expected a webhook object");
  }
  return value as Record<string, unknown>;
}

function boundedArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_WHATSAPP_WEBHOOK_MESSAGES) {
    return invalid("Webhook array must contain at most 20 entries");
  }
  return value;
}

function identifier(value: unknown, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    Buffer.byteLength(value, "utf8") > 256 ||
    /[\s\p{Cc}]/u.test(value)
  ) {
    return invalid(`Invalid ${label}`);
  }
  return value;
}

export function canonicalWhatsappPhone(value: unknown): string {
  if (typeof value !== "string" || !/^[1-9]\d{7,14}$/u.test(value)) {
    return invalid("WhatsApp phone must contain 8–15 international digits");
  }
  return value;
}

export function boundedWhatsappText(value: unknown): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.length > MAX_WHATSAPP_TEXT_LENGTH ||
    value.includes("\u0000")
  ) {
    return invalid("WhatsApp text must contain 1–4096 characters");
  }
  return value;
}

/** Verify the original bytes before decoding; all validation completes before callers persist. */
export function verifyWhatsappWebhook(input: {
  rawBody: Uint8Array;
  signature: string | undefined;
  secret: string;
  /** Cloud receives reactions and other event types that are not customer text. */
  skipUnsupportedMessages?: boolean;
}): VerifiedWhatsappMessage[] {
  if (input.rawBody.byteLength > MAX_WHATSAPP_WEBHOOK_BYTES) {
    throw new WhapWebhookError(
      413,
      "WHATSAPP_WEBHOOK_TOO_LARGE",
      "Webhook exceeds 65536 bytes",
    );
  }
  if (Buffer.byteLength(input.secret, "utf8") < 32) {
    throw new RangeError("Whap webhook secret must contain at least 32 bytes");
  }
  if (!input.signature || !/^sha256=[a-fA-F0-9]{64}$/u.test(input.signature)) {
    throw new WhapWebhookError(
      401,
      "WHATSAPP_SIGNATURE_INVALID",
      "Invalid webhook signature",
    );
  }
  const expected = createHmac("sha256", input.secret)
    .update(input.rawBody)
    .digest();
  const received = Buffer.from(input.signature.slice(7), "hex");
  if (!timingSafeEqual(expected, received)) {
    throw new WhapWebhookError(
      401,
      "WHATSAPP_SIGNATURE_INVALID",
      "Invalid webhook signature",
    );
  }

  let decoded: unknown;
  try {
    decoded = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody),
    );
  } catch {
    return invalid("Webhook must be UTF-8 JSON");
  }
  const payload = record(decoded);
  if (payload["object"] !== "whatsapp_business_account") {
    return invalid("Unsupported webhook object");
  }

  const result: VerifiedWhatsappMessage[] = [];
  let changeCount = 0;
  let messageCount = 0;
  for (const entryValue of boundedArray(payload["entry"])) {
    for (const changeValue of boundedArray(record(entryValue)["changes"])) {
      if (++changeCount > MAX_WHATSAPP_WEBHOOK_MESSAGES) {
        return invalid("Webhook contains too many changes");
      }
      const change = record(changeValue);
      if (change["field"] !== "messages") continue;
      const value = record(change["value"]);
      if (value["messaging_product"] !== "whatsapp") {
        return invalid("Unsupported messaging product");
      }
      // Delivery/status notifications do not admit a new customer message.
      if (value["messages"] === undefined) continue;
      const accountId = identifier(
        record(value["metadata"])["phone_number_id"],
        "receiving account",
      );
      for (const messageValue of boundedArray(value["messages"])) {
        if (++messageCount > MAX_WHATSAPP_WEBHOOK_MESSAGES) {
          return invalid("Webhook contains too many messages");
        }
        const message = record(messageValue);
        if (!["text", "document", "image"].includes(String(message["type"]))) {
          if (input.skipUnsupportedMessages) continue;
          return invalid("Only text, PDF and image messages are supported");
        }
        const providerMessageId = identifier(
          message["id"],
          "provider message ID",
        );
        const sender = canonicalWhatsappPhone(message["from"]);
        let text: string;
        let media: VerifiedWhatsappMessage["media"];
        if (message["type"] === "text") {
          text = boundedWhatsappText(record(message["text"])["body"]);
        } else {
          const file = record(message[String(message["type"])]);
          const mimeType = file["mime_type"];
          if (
            mimeType !== "application/pdf" &&
            mimeType !== "image/jpeg" &&
            mimeType !== "image/png"
          )
            return invalid("Unsupported document MIME type");
          if (message["type"] === "image" && mimeType === "application/pdf")
            return invalid("Invalid image MIME type");
          const rawName =
            file["filename"] ??
            (mimeType === "application/pdf"
              ? "document.pdf"
              : mimeType === "image/png"
                ? "image.png"
                : "image.jpg");
          if (typeof rawName !== "string" || rawName.length > 512)
            return invalid("Invalid document filename");
          const fileName = rawName
            .split(/[\\/]/u)
            .at(-1)
            ?.replace(/[\p{Cc}]/gu, "")
            .trim();
          if (
            !fileName ||
            fileName === "." ||
            fileName === ".." ||
            fileName.length > 180
          )
            return invalid("Invalid document filename");
          const digest = file["sha256"];
          if (
            digest !== undefined &&
            (typeof digest !== "string" ||
              !/^(?:[a-fA-F0-9]{64}|[A-Za-z0-9+/]{43}=)$/u.test(digest))
          )
            return invalid("Invalid media SHA-256");
          media = {
            id: identifier(file["id"], "provider media ID"),
            mimeType,
            fileName,
            ...(digest === undefined ? {} : { sha256: digest }),
          };
          text =
            file["caption"] === undefined || file["caption"] === ""
              ? `[Document received: ${fileName}]`
              : boundedWhatsappText(file["caption"]);
        }
        const timestamp = message["timestamp"];
        if (typeof timestamp !== "string" || !/^\d{1,12}$/u.test(timestamp)) {
          return invalid("Invalid message timestamp");
        }
        const occurredAt = new Date(Number(timestamp) * 1000).toISOString();
        const quotedProviderMessageId =
          message["context"] === undefined
            ? undefined
            : identifier(
                record(message["context"])["id"],
                "quoted provider message ID",
              );
        const fields = {
          accountId,
          providerMessageId,
          sender,
          text,
          occurredAt,
          ...(media === undefined ? {} : { media }),
          ...(quotedProviderMessageId === undefined
            ? {}
            : { quotedProviderMessageId }),
        };
        // Hash the per-message semantic fields, independent of batch ordering/whitespace.
        result.push({
          ...fields,
          payloadHash: createHash("sha256")
            .update(JSON.stringify(fields))
            .digest("hex"),
        });
      }
    }
  }
  return result;
}
