import { createHash, timingSafeEqual } from "node:crypto";
import type { RequestId, TraceId } from "@durbash/shared";
import type { FastifyInstance } from "fastify";
import {
  MAX_WHATSAPP_WEBHOOK_BYTES,
  MAX_WHATSAPP_WEBHOOK_MESSAGES,
  WhapWebhookError,
  canonicalWhatsappPhone,
  verifyWhatsappWebhook,
  type VerifiedWhatsappMessage,
} from "../loan-whatsapp/webhook.js";

export const CLOUD_WHATSAPP_WEBHOOK_PATH =
  "/webhooks/loan-whatsapp/cloud/:connectionId";

export interface CloudWebhookConnection {
  readonly connectionId: string;
  readonly phoneNumberId: string;
  readonly wabaId: string;
  readonly appSecret: string;
  readonly verifyToken: string;
}

export interface CloudWhatsappStatus {
  readonly accountId: string;
  readonly providerMessageId: string;
  readonly recipient: string;
  readonly status: "sent" | "delivered" | "read" | "failed";
  readonly occurredAt: string;
  readonly errorCodes: readonly number[];
  readonly payloadHash: string;
}
export interface CloudTemplateStatusEvent {
  readonly connectionId: string;
  readonly wabaId: string;
  readonly providerTemplateId: string;
  readonly event: string;
  readonly payloadHash: string;
}

function invalid(): never {
  throw new WhapWebhookError(
    400,
    "WHATSAPP_CLOUD_WEBHOOK_INVALID",
    "Invalid WhatsApp Cloud webhook",
  );
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || !value || Array.isArray(value))
    return invalid();
  return value as Record<string, unknown>;
}

function boundedArray(value: unknown): unknown[] {
  if (!Array.isArray(value) || value.length > MAX_WHATSAPP_WEBHOOK_MESSAGES)
    return invalid();
  return value;
}

function connectionId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/iu.test(
      value,
    )
  );
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** HMAC first; both WABA and phone must match the connection selected by the URL. */
export function verifyCloudWhatsappWebhook(input: {
  rawBody: Uint8Array;
  signature: string | undefined;
  connection: Pick<
    CloudWebhookConnection,
    "connectionId" | "phoneNumberId" | "wabaId" | "appSecret"
  >;
}): {
  messages: VerifiedWhatsappMessage[];
  statuses: CloudWhatsappStatus[];
  templateStatuses: CloudTemplateStatusEvent[];
} {
  const { connection } = input;
  if (
    !connectionId(connection.connectionId) ||
    !/^[1-9][0-9]{0,31}$/u.test(connection.phoneNumberId) ||
    !/^[1-9][0-9]{0,31}$/u.test(connection.wabaId)
  )
    return invalid();
  const messages = verifyWhatsappWebhook({
    rawBody: input.rawBody,
    signature: input.signature,
    secret: connection.appSecret,
    skipUnsupportedMessages: true,
  });
  // JSON decoding can only happen after the shared verifier authenticated these exact bytes.
  const payload = record(
    JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(input.rawBody),
    ) as unknown,
  );
  const statuses: CloudWhatsappStatus[] = [];
  const templateStatuses: CloudTemplateStatusEvent[] = [];
  const accountId = `meta:${connection.connectionId}`;
  let changeCount = 0;
  for (const entryValue of boundedArray(payload["entry"])) {
    const entry = record(entryValue);
    if (entry["id"] !== connection.wabaId) return invalid();
    for (const changeValue of boundedArray(entry["changes"])) {
      if (++changeCount > MAX_WHATSAPP_WEBHOOK_MESSAGES) return invalid();
      const change = record(changeValue);
      if (change["field"] === "message_template_status_update") {
        const value = record(change["value"]);
        const rawId = value["message_template_id"];
        const id =
          typeof rawId === "string"
            ? rawId
            : typeof rawId === "number" && Number.isSafeInteger(rawId)
              ? String(rawId)
              : "";
        const event = value["event"];
        if (
          !/^[1-9][0-9]{0,31}$/u.test(id) ||
          typeof event !== "string" ||
          !/^[A-Z_]{1,64}$/u.test(event)
        )
          return invalid();
        const fields = {
          connectionId: connection.connectionId,
          wabaId: connection.wabaId,
          providerTemplateId: id,
          event,
        };
        templateStatuses.push({
          ...fields,
          payloadHash: hash({ ...fields, time: entry["time"] ?? null, value }),
        });
        continue;
      }
      if (change["field"] !== "messages") continue;
      const value = record(change["value"]);
      if (
        value["messaging_product"] !== "whatsapp" ||
        record(value["metadata"])["phone_number_id"] !==
          connection.phoneNumberId
      )
        return invalid();
      for (const statusValue of value["statuses"] === undefined
        ? []
        : boundedArray(value["statuses"])) {
        const status = record(statusValue);
        if (
          !["sent", "delivered", "read", "failed"].includes(
            String(status["status"]),
          )
        )
          return invalid();
        if (statuses.length >= MAX_WHATSAPP_WEBHOOK_MESSAGES) return invalid();
        const id = status["id"];
        const timestamp = status["timestamp"];
        if (
          typeof id !== "string" ||
          !/^[^\s\p{Cc}]{1,256}$/u.test(id) ||
          Buffer.byteLength(id) > 256 ||
          typeof timestamp !== "string" ||
          !/^\d{1,12}$/u.test(timestamp)
        )
          return invalid();
        const errorCodes = (
          status["errors"] === undefined ? [] : boundedArray(status["errors"])
        ).map((item) => {
          const code = record(item)["code"];
          if (
            typeof code !== "number" ||
            !Number.isSafeInteger(code) ||
            code < 0
          )
            return invalid();
          return code;
        });
        const fields = {
          accountId,
          providerMessageId: id,
          recipient: canonicalWhatsappPhone(status["recipient_id"]),
          status: status["status"] as CloudWhatsappStatus["status"],
          occurredAt: new Date(Number(timestamp) * 1000).toISOString(),
          errorCodes,
        };
        statuses.push({ ...fields, payloadHash: hash(fields) });
      }
    }
  }
  return {
    messages: messages.map((message) => {
      if (message.accountId !== connection.phoneNumberId) return invalid();
      if (message.media && !/^[1-9][0-9]{0,31}$/u.test(message.media.id))
        return invalid();
      const fields = {
        accountId,
        providerMessageId: message.providerMessageId,
        sender: message.sender,
        text: message.text,
        occurredAt: message.occurredAt,
        ...(message.media === undefined ? {} : { media: message.media }),
        ...(message.quotedProviderMessageId === undefined
          ? {}
          : { quotedProviderMessageId: message.quotedProviderMessageId }),
      };
      return { ...fields, payloadHash: hash(fields) };
    }),
    statuses,
    templateStatuses,
  };
}

export interface CloudWebhookContext {
  readonly requestId: RequestId;
  readonly traceId: TraceId;
}

/** Callbacks MUST commit durable admission/receipts before resolving; no LLM work belongs here. */
export function registerCloudWebhookRoutes(
  app: FastifyInstance,
  dependencies: {
    resolveConnection(
      connectionId: string,
    ): Promise<CloudWebhookConnection | null>;
    onMessages(
      messages: readonly VerifiedWhatsappMessage[],
      connection: CloudWebhookConnection,
      context: CloudWebhookContext,
    ): Promise<void>;
    onStatuses(
      statuses: readonly CloudWhatsappStatus[],
      connection: CloudWebhookConnection,
      context: CloudWebhookContext,
    ): Promise<void>;
    onTemplateStatuses?(
      events: readonly CloudTemplateStatusEvent[],
      connection: CloudWebhookConnection,
      context: CloudWebhookContext,
    ): Promise<void>;
    onVerified?(connection: CloudWebhookConnection): Promise<void>;
  },
): void {
  void app.register((webhooks, _options, done) => {
    webhooks.removeContentTypeParser("application/json");
    webhooks.addContentTypeParser(
      "application/json",
      { parseAs: "buffer", bodyLimit: MAX_WHATSAPP_WEBHOOK_BYTES },
      (_request, body, parsed) => parsed(null, body),
    );
    // Verification queries contain the verify token: never allow Fastify request logging here.
    webhooks.get<{
      Params: { connectionId: string };
      Querystring: Record<string, unknown>;
    }>(
      CLOUD_WHATSAPP_WEBHOOK_PATH,
      { logLevel: "silent" },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (!connectionId(request.params.connectionId))
          return reply
            .code(404)
            .send({ code: "WHATSAPP_CLOUD_CONNECTION_NOT_FOUND" });
        try {
          const connection = await dependencies.resolveConnection(
            request.params.connectionId,
          );
          if (
            !connection ||
            connection.connectionId !== request.params.connectionId
          )
            return reply
              .code(404)
              .send({ code: "WHATSAPP_CLOUD_CONNECTION_NOT_FOUND" });
          const token = request.query["hub.verify_token"];
          const challenge = request.query["hub.challenge"];
          if (
            request.query["hub.mode"] !== "subscribe" ||
            typeof token !== "string" ||
            token.length > 4096 ||
            typeof challenge !== "string" ||
            !/^[^\p{Cc}]{1,1024}$/u.test(challenge) ||
            !connection.verifyToken ||
            !timingSafeEqual(
              createHash("sha256").update(token).digest(),
              createHash("sha256").update(connection.verifyToken).digest(),
            )
          )
            return reply
              .code(403)
              .send({ code: "WHATSAPP_CLOUD_VERIFICATION_FAILED" });
          await dependencies.onVerified?.(connection);
          return reply.type("text/plain").send(challenge);
        } catch {
          return reply
            .code(503)
            .send({ code: "WHATSAPP_CLOUD_TEMPORARILY_UNAVAILABLE" });
        }
      },
    );

    webhooks.post<{ Params: { connectionId: string }; Body: Buffer }>(
      CLOUD_WHATSAPP_WEBHOOK_PATH,
      { bodyLimit: MAX_WHATSAPP_WEBHOOK_BYTES, logLevel: "silent" },
      async (request, reply) => {
        reply.header("cache-control", "no-store");
        if (!connectionId(request.params.connectionId))
          return reply
            .code(404)
            .send({ code: "WHATSAPP_CLOUD_CONNECTION_NOT_FOUND" });
        if (
          Object.keys(request.query as object).length ||
          !Buffer.isBuffer(request.body)
        )
          return reply
            .code(400)
            .send({ code: "WHATSAPP_CLOUD_WEBHOOK_INVALID" });
        try {
          const connection = await dependencies.resolveConnection(
            request.params.connectionId,
          );
          if (
            !connection ||
            connection.connectionId !== request.params.connectionId
          )
            return reply
              .code(404)
              .send({ code: "WHATSAPP_CLOUD_CONNECTION_NOT_FOUND" });
          const header = request.headers["x-hub-signature-256"];
          const result = verifyCloudWhatsappWebhook({
            rawBody: request.body,
            signature: typeof header === "string" ? header : undefined,
            connection,
          });
          const context = {
            requestId: request.durbashRequestId,
            traceId: request.durbashTraceId,
          };
          if (result.messages.length)
            await dependencies.onMessages(result.messages, connection, context);
          if (result.statuses.length)
            await dependencies.onStatuses(result.statuses, connection, context);
          if (result.templateStatuses.length) {
            // A 2xx must never silently lose a lifecycle event when sync is absent.
            if (!dependencies.onTemplateStatuses)
              throw new Error("Template sync unavailable");
            await dependencies.onTemplateStatuses(
              result.templateStatuses,
              connection,
              context,
            );
          }
          return { received: true };
        } catch (error) {
          if (error instanceof WhapWebhookError)
            return reply.code(error.statusCode).send({ code: error.code });
          return reply
            .code(503)
            .send({ code: "WHATSAPP_CLOUD_TEMPORARILY_UNAVAILABLE" });
        }
      },
    );
    done();
  });
}
