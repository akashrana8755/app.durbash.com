import { createHmac, randomUUID } from "node:crypto";
import { localWhapBaseUrl, type LoanWhatsappConfig } from "./config.js";
import { boundedWhatsappText, canonicalWhatsappPhone } from "./webhook.js";

export class WhapAdapterError extends Error {
  readonly code = "WHAP_SIMULATOR_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "WhapAdapterError";
  }
}

function messageIdentifier(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[^\s\p{Cc}]{1,256}$/u.test(value) ||
    Buffer.byteLength(value, "utf8") > 256
  ) {
    throw new WhapAdapterError("Invalid simulator message ID");
  }
  return value;
}

async function readBoundedJson(
  response: Response,
): Promise<Record<string, unknown>> {
  if (!response.body) throw new WhapAdapterError("Empty simulator response");
  const reader = (response.body as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 65_536) {
        await reader.cancel();
        throw new WhapAdapterError("Simulator response exceeds 65536 bytes");
      }
      chunks.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (typeof value !== "object" || value === null || Array.isArray(value))
      throw new Error();
    return value as Record<string, unknown>;
  } catch {
    throw new WhapAdapterError("Invalid simulator JSON response");
  }
}

/** Explicit development adapter. It never chooses a production WhatsApp endpoint. */
export function createWhapAdapter(
  config: LoanWhatsappConfig,
  fetchImpl: typeof fetch = fetch,
) {
  if (config.enabled !== true || config.provider !== "whap") {
    throw new WhapAdapterError("Whap simulator must be explicitly enabled");
  }
  const origin = localWhapBaseUrl(config.baseUrl);
  const documentOrigin = config.documentBaseUrl
    ? localWhapBaseUrl(config.documentBaseUrl)
    : null;
  const accountIds = new Set(
    config.accounts.map((account) => account.accountId),
  );
  const timeoutMs = config.requestTimeoutMs;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 10_000) {
    throw new WhapAdapterError(
      "Simulator timeout must be between 100 and 10000 ms",
    );
  }

  function account(value: string): string {
    if (!accountIds.has(value))
      throw new WhapAdapterError("Unconfigured receiving account");
    return value;
  }

  async function request(
    path: string,
    body?: unknown,
  ): Promise<Record<string, unknown>> {
    try {
      const response = await fetchImpl(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
        ...(body === undefined
          ? {}
          : {
              headers: { "content-type": "application/json" },
              body: JSON.stringify(body),
            }),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new WhapAdapterError(
          `Simulator returned HTTP ${response.status}`,
        );
      }
      return await readBoundedJson(response);
    } catch (error) {
      if (error instanceof WhapAdapterError) throw error;
      throw new WhapAdapterError("Whap simulator request failed or timed out");
    }
  }

  return {
    /** Authenticated local media bridge; bytes never become an arbitrary public URL. */
    async sendDocument(input: {
      accountId: string;
      recipient: string;
      caption: string;
      fileName: string;
      mimeType: string;
      bytes: Uint8Array;
    }): Promise<{ providerMessageId: string }> {
      if (!documentOrigin)
        throw new WhapAdapterError("Whap document transport is not configured");
      if (
        typeof input.caption !== "string" ||
        input.caption.length > 1024 ||
        [...input.caption].some((character) => {
          const code = character.charCodeAt(0);
          return code < 32 && ![9, 10, 13].includes(code);
        }) ||
        !input.fileName.trim() ||
        input.fileName.length > 180 ||
        /[\\/\p{Cc}]/u.test(input.fileName) ||
        !/^[a-zA-Z0-9!#$&^_.+-]+\/[a-zA-Z0-9!#$&^_.+-]+$/.test(
          input.mimeType,
        ) ||
        input.mimeType.length > 120 ||
        !(input.bytes instanceof Uint8Array) ||
        !input.bytes.byteLength ||
        input.bytes.byteLength > 10 * 1024 * 1024
      )
        throw new WhapAdapterError("Invalid outgoing document");
      const body = JSON.stringify({
        id: randomUUID(),
        accountId: account(input.accountId),
        recipient: canonicalWhatsappPhone(input.recipient),
        caption: input.caption,
        fileName: input.fileName,
        mimeType: input.mimeType,
        data: Buffer.from(input.bytes).toString("base64"),
      });
      const timestamp = Date.now().toString();
      const signature = createHmac("sha256", config.webhookSecret)
        .update(`${timestamp}.${body}`)
        .digest("hex");
      try {
        const response = await fetchImpl(
          `${documentOrigin}/internal/business-documents`,
          {
            method: "POST",
            redirect: "error",
            signal: AbortSignal.timeout(timeoutMs),
            headers: {
              "content-type": "application/json",
              "x-durbash-document-time": timestamp,
              "x-durbash-document-signature": signature,
            },
            body,
          },
        );
        if (!response.ok) {
          await response.body?.cancel();
          throw new WhapAdapterError(
            `Simulator document transport returned HTTP ${response.status}`,
          );
        }
        const result = await readBoundedJson(response);
        return {
          providerMessageId: messageIdentifier(result["providerMessageId"]),
        };
      } catch (error) {
        if (error instanceof WhapAdapterError) throw error;
        throw new WhapAdapterError(
          "Whap document transport failed or timed out",
        );
      }
    },
    async health(): Promise<void> {
      const result = await request("/health");
      if (result["ok"] !== true)
        throw new WhapAdapterError("Simulator health check failed");
    },

    /** Whap accepts the simulation asynchronously; verify DB/webhook results separately. */
    async simulateIncomingText(input: {
      accountId: string;
      sender: string;
      text: string;
      providerMessageId: string;
      occurredAt: string;
    }): Promise<{ providerMessageId: string }> {
      const providerMessageId = messageIdentifier(input.providerMessageId);
      const occurredAt = Date.parse(input.occurredAt);
      if (!Number.isFinite(occurredAt) || occurredAt < 0) {
        throw new WhapAdapterError("Invalid simulator message timestamp");
      }
      const result = await request("/mock/simulate-message", {
        from: canonicalWhatsappPhone(input.sender),
        to: account(input.accountId),
        message: {
          id: providerMessageId,
          timestamp: Math.floor(occurredAt / 1000).toString(),
          type: "text",
          text: { body: boundedWhatsappText(input.text) },
        },
      });
      if (result["success"] !== true)
        throw new WhapAdapterError("Simulator did not accept incoming message");
      return { providerMessageId };
    },

    /** Sends only to Whap's local mock store, never a WhatsApp customer. */
    async sendText(input: {
      accountId: string;
      recipient: string;
      text: string;
    }): Promise<{ providerMessageId: string }> {
      const result = await request(
        `/v22.0/${encodeURIComponent(account(input.accountId))}/messages`,
        {
          messaging_product: "whatsapp",
          to: canonicalWhatsappPhone(input.recipient),
          type: "text",
          text: { body: boundedWhatsappText(input.text) },
        },
      );
      const messages = result["messages"];
      if (!Array.isArray(messages) || messages.length !== 1) {
        throw new WhapAdapterError("Invalid simulator send result");
      }
      const message: unknown = messages[0];
      if (
        typeof message !== "object" ||
        message === null ||
        !("id" in message)
      ) {
        throw new WhapAdapterError("Simulator did not return a message ID");
      }
      return { providerMessageId: messageIdentifier(message.id) };
    },
  };
}

export type WhapAdapter = ReturnType<typeof createWhapAdapter>;
